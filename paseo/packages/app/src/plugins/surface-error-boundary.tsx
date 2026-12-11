import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

interface SurfaceErrorBoundaryProps {
  children: ReactNode;
  installation: object;
  resetKey?: unknown;
  Surface: unknown;
  renderError?(error: string): ReactNode;
  /**
   * Room the screen keeps free at the top (a floating header and its fade): the error is drawn below
   * it, never under the header where it cannot be seen.
   */
  topInset?: number;
}

interface SurfaceErrorBoundaryState {
  error: string | null;
  /** Bumped by Retry: the surface mounts afresh (new state, new queries). */
  attempt: number;
}

export class SurfaceErrorBoundary extends Component<
  SurfaceErrorBoundaryProps,
  SurfaceErrorBoundaryState
> {
  state: SurfaceErrorBoundaryState = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<SurfaceErrorBoundaryState> {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.warn("[Plugins] Surface render failed", error, info.componentStack);
  }

  componentDidUpdate(previous: SurfaceErrorBoundaryProps): void {
    if (
      this.state.error &&
      (previous.installation !== this.props.installation ||
        previous.resetKey !== this.props.resetKey ||
        previous.Surface !== this.props.Surface)
    ) {
      this.setState({ error: null });
    }
  }

  private retry = (): void => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };

  render() {
    if (this.state.error) {
      if (this.props.renderError) return this.props.renderError(this.state.error);
      return (
        <View style={[styles.error, { paddingTop: this.props.topInset ?? 0 }]} testID="plugin-surface-error">
          <Text style={styles.errorText}>Plugin failed: {this.state.error}</Text>
          <Pressable
            testID="plugin-surface-retry"
            accessibilityRole="button"
            onPress={this.retry}
            style={styles.retry}
          >
            <Text style={styles.retryText}>Retry</Text>
          </Pressable>
        </View>
      );
    }
    return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>;
  }
}

const styles = StyleSheet.create((theme) => ({
  error: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
    alignItems: "flex-start",
  },
  errorText: {
    color: theme.colors.statusDanger,
  },
  retry: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  retryText: {
    color: theme.colors.foreground,
  },
}));
