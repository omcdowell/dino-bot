import { AppRegistry, AppState, Platform, Settings } from "react-native";
import * as Updates from "expo-updates";
import { runningPreview, startApp as startAppOn, type OtaPreview } from "./preview-start";

export const runningOtaPreview: OtaPreview | null = runningPreview(Updates);

export function startApp(loadApp: () => void): void {
  startAppOn(
    {
      os: Platform.OS,
      settings: Settings,
      appState: AppState,
      appRegistry: AppRegistry,
      updates: Updates,
    },
    loadApp,
  );
}
