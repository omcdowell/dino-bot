import type { ReactElement } from "react";
import type { LicenceRow } from "./licences-model";

export interface LicencesListProps {
  rows: LicenceRow[];
  renderRow: (row: LicenceRow) => ReactElement;
}
