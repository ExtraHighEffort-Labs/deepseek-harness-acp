import { join } from 'node:path';

// Use the same overlays for live sessions, diagnostics and archive workers.
// Cordis warns on unknown plugin IDs, including patches that disable a tool.
export function sdkPatchFiles(version, { v2 = false, questions = false, teamwork = false, autoCompact = false } = {}) {
  const files = ['profile.yml'];
  if (version.startsWith('0.3.')) {
    files.push(v2 && teamwork ? 'v2/workflow.yml' : 'workflow-off.yml');
  } else {
    files.push('session-environment-off.yml');
  }
  if (v2) {
    files.push('v2/profile.yml');
    if (autoCompact) files.push('v2/auto-compact.yml');
    if (questions) files.push('v2/questions.yml');
    if (teamwork) files.push('v2/teamwork.yml');
  }
  return files.map(file => join(import.meta.dirname, file));
}
