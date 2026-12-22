const VOICE_PROMPT_BLOCK_START = "<paseo_voice_mode>";

// Voice mode off used to leave a "<paseo_voice_mode>Paseo voice mode is now off. ..." block in the
// agent's system prompt. Off now means no block at all; records saved with the old block lose it when
// the prompt is rendered (stripRetiredVoiceModeNote, via composeSystemPromptParts).
const RETIRED_VOICE_OFF_NOTE =
  /\s*<paseo_voice_mode>\s*Paseo voice mode is now off\.[\s\S]*?<\/paseo_voice_mode>/g;

/** Removes the retired voice-off block and the space before it; the rest (an active voice block too) is kept. */
export function stripRetiredVoiceModeNote(prompt: string): string {
  if (!prompt.includes(VOICE_PROMPT_BLOCK_START)) return prompt;
  return prompt.replace(RETIRED_VOICE_OFF_NOTE, "").trim();
}
