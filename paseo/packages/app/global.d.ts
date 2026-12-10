declare module "*.css";
declare module "*.html?raw" {
  const content: string;
  export default content;
}
// On-demand data assets (metro.config.cjs assetExts): the import is a Metro asset id for
// src/on-demand/text-asset, never the file's text.
declare module "*.txt" {
  const assetId: number;
  export default assetId;
}
declare module "*.html" {
  const assetId: number;
  export default assetId;
}
// metro.config.cjs / vitest.config.ts alias: Lucide's context module, without the all-icons root.
declare module "lucide-react-native/context" {
  export { LucideProvider } from "lucide-react-native";
  export function useLucideContext(): { strokeWidth?: number | string } | null;
}
