import type { CheckoutHeadState } from "../../utils/checkout-git.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";

/** Git's answer when the checkout is still as the service last read it. */
export async function readUnchangedCheckoutHead(
  service: WorkspaceGitService,
  cwd: string,
): Promise<CheckoutHeadState> {
  const git = service.peekSnapshot(cwd)?.git;
  const hasUpstream = git?.aheadOfOrigin != null && git.behindOfOrigin != null;
  return {
    branch: git?.currentBranch ?? null,
    headSha: null,
    aheadBehindUpstream: hasUpstream
      ? { ahead: git.aheadOfOrigin ?? 0, behind: git.behindOfOrigin ?? 0 }
      : null,
    isDirty: git?.isDirty ?? false,
  };
}
