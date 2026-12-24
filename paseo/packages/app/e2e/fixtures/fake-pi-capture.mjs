const COMMAND = "/paseo_capture_entries ";

/**
 * Answers the daemon's request for the session's user entries, which it makes before it replays a
 * chat's history. The daemon loads the extension behind it into every pi it starts, so a real pi
 * always answers; one that does not costs each new chat the 30 s timeout. No turn runs for it.
 * True when the prompt was this request.
 */
export function answerEntryCapture(command, messages, write) {
  if (command.type !== "prompt" || !command.message.startsWith(COMMAND)) return false;
  const payload = Buffer.from(command.message.slice(COMMAND.length), "base64url").toString("utf8");
  const entries = messages.flatMap((message, index) => {
    if (message.role !== "user") return [];
    const text = message.content.map((part) => part.text ?? "").join("");
    return [{ id: `entry-${index}`, parentId: null, text }];
  });
  const capture = { ...JSON.parse(payload), treeEntries: entries, contextEntries: entries };
  write({
    type: "extension_ui_request",
    id: `capture-${capture.requestId}`,
    method: "notify",
    message: `PASEO_ENTRY_CAPTURE ${JSON.stringify(capture)}`,
  });
  write({
    id: command.id,
    type: "response",
    command: command.type,
    success: true,
    data: { agentInvoked: false },
  });
  return true;
}
