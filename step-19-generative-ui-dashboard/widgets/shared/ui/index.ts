// The Stockroom widget library (step 19). A widget imports its parts from
// here and puts them together; the parts share props (PartProps), number
// formats (formatValue) and the host's theme (theme.css, parts.css).
//
//   KpiCard / KpiRow   one headline number, its change and its target
//   DataTable          rows of records, with a footer for Load more
//   BarChart           a trend (columns) or a ranking (rows), with estimates
//   FormPanel / Field  a form the user sends themselves
//   ReportView         the state of a report, import or task, then its result
//
// PartFrame and WidgetShell are the frames they sit in.

import "./parts.css";

export { BarChart, type BarChartProps } from "./BarChart";
export { DataTable, type Column, type DataTableProps } from "./DataTable";
export { Field, FieldRow, FormPanel, type FormPanelProps } from "./FormPanel";
export { KpiCard, KpiRow, type KpiCardProps } from "./KpiCard";
export { PartFrame, WidgetShell } from "./Part";
export { ReportView, StatusBadge, type ReportViewProps } from "./ReportView";
export * from "./parts";
