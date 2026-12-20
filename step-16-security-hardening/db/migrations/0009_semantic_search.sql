-- 0009: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- pgvector adds a vector type, distance operators (<=> is cosine distance)
-- and vector indexes to Postgres, so passages and their embeddings live in
-- the same database, the same tables and under the same row-level security
-- as every other business row. No separate vector database, and no second
-- place where one company's documents could reach another.
--
-- Three changes:
-- 1. policy_documents: one row per policy document a company has, such as
--    its discount rules.
-- 2. policy_passages: one row per rule (one passage), with the document and
--    line it came from, so every answer can cite exactly where it came from,
--    and the rule's embedding: 1,024 numbers from bge-m3 on Workers AI.
-- 3. products: a plain description of each product, and its embedding, so
--    find_products can search the catalog by meaning.
--
-- The company and the vector sit on the SAME row (lesson 19.13): the search
-- filters by company and orders by distance in one table, so a vector index
-- can never fill its candidates with other companies' passages.
--
-- Every embedding is stored with the name of the model that made it. A
-- question must be embedded by the same model as the passages it is compared
-- with, so the search reads only rows of the current model, and says so when
-- a company's passages were made by another one (lesson 19.16).
--
-- The vectors themselves are written by `npm run embed` and by the
-- add_policy_document tool, never by a migration: a migration can't call
-- Workers AI.

-- Per database, not per project: npm run db:migrate runs this file on every
-- tenant database, so a dedicated company's own project gets it too.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id      text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- A short name for the document, such as discounts or credit-terms.
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  -- What a citation shows, such as "Discount rules".
  title       text NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 100),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Who loaded this version: a Better Auth user ID, or "npm-run-embed".
  updated_by  text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id          text    NOT NULL,
  document_id     text    NOT NULL,
  -- The line in the document, counted from its first line (the title), so a
  -- person can open the file and find the rule.
  line            integer NOT NULL CHECK (line >= 1),
  content         text    NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
  -- The dimensions must match the model: bge-m3 makes 1,024 numbers.
  embedding       vector(1024) NOT NULL,
  embedding_model text    NOT NULL CHECK (btrim(embedding_model) <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- A new version of a document replaces its passages; deleting the
  -- document deletes them with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN description text CHECK (btrim(description) <> '' AND length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model text,
  -- An embedding is always stored with the model that made it.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

COMMENT ON TABLE public.policy_documents IS 'A company''s policy documents, such as its discount rules or returns policy.';
COMMENT ON TABLE public.policy_passages IS 'One rule of a policy document per row, with its line number and its embedding, for search by meaning.';
COMMENT ON COLUMN public.policy_passages.line IS 'The line of the document the rule is on, counted from the title, for citations.';
COMMENT ON COLUMN public.policy_passages.embedding IS 'The rule as 1,024 numbers from the embeddings model named in embedding_model.';
COMMENT ON COLUMN public.products.description IS 'One plain sentence about the product, searched by meaning by find_products.';

-- Protected like every company table (0006, 0008): row-level security forced,
-- even for the table owner, and one policy on the company set for the
-- transaction, for reading (USING) and for writing (WITH CHECK).
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.policy_documents FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.policy_passages FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads both tables (the search tools) and replaces a
-- document's passages (add_policy_document): DELETE is for the old version.
-- TRUNCATE ignores row-level security, so nobody keeps it.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_connector;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_connector, CURRENT_USER;

-- One plain sentence for each sample product, for every company that has it.
-- A migration that changes rows sets the company for each company's rows,
-- as 0006 asks, so it would work for an owner without BYPASSRLS too.
DO $$
DECLARE
  company text;
BEGIN
  FOR company IN SELECT DISTINCT org_id FROM public.products ORDER BY org_id LOOP
    PERFORM set_config('app.tenant_id', company, true);
    UPDATE public.products AS p
       SET description = d.description
      FROM (VALUES
        ('Black tea 950g',             'Strong loose black tea leaves for brewing hot tea or milky chai.'),
        ('Mango juice 1L',             'Sweet mango fruit drink, best served chilled on a hot summer day.'),
        ('Mineral water 6x1.5L',       'Six large bottles of still drinking water for the home or office.'),
        ('Basmati rice 5kg',           'Long-grain aromatic rice for biryani, pulao and everyday meals.'),
        ('Cooking oil 5L',             'Vegetable oil for frying, sauteing and everyday home cooking.'),
        ('Sugar 1kg',                  'White granulated sugar for sweetening tea, desserts and baking.'),
        ('Wheat flour 10kg',           'Whole wheat atta flour for making roti, chapati and paratha.'),
        ('Dishwashing liquid 1L',      'Lemon dish soap that cuts grease from plates, pots and pans.'),
        ('Laundry powder 2kg',         'Washing powder that removes stains from clothes in machines or by hand.'),
        ('Chocolate biscuits 12-pack', 'Crunchy chocolate cookies in snack packs, popular with children.'),
        ('Salted crisps 100g',         'Thin fried potato chips with salt, a quick savoury snack.')
      ) AS d (name, description)
     WHERE p.org_id = company AND p.name = d.name;
  END LOOP;
  -- Leave no company set for the rest of this migration's transaction.
  PERFORM set_config('app.tenant_id', '', true);
END $$;
