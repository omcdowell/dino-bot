import type * as RealBottomSheet from "@gorhom/bottom-sheet";
import * as stub from "./gorhom-bottom-sheet";

// Browsers refuse an import of a name a module does not export, so one name missing from the stub
// stops every browser test that reaches it. This line fails the typecheck first.
export const complete: Record<keyof typeof RealBottomSheet, unknown> = stub;
