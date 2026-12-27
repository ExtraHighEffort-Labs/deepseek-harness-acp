// Runs Harness's installed sdk profile with only the system prompt module added.
// Harness owns stdin and stdout. IPC carries the calls that the adapter's own
// worker makes inside this process.
import { fromHarness, installation } from '../src/installation.js';
import { sdkPatchFiles } from '../src/profile.js';
import { installSystemPrompt } from '../src/v2/system-prompt.js';

const [boot, app] = await Promise.all(
  ['dsh/profile-boot', 'dsh-app-boot'].map(name => fromHarness(installation(), name)));
const { ctx, shutdown } = await boot.runProfile({
  profile: 'sdk',
  args: [],
  patchFiles: sdkPatchFiles(app.getDshRuntimeVersion(), { v2: true }),
  environment: app.loadLayeredEnv('dsh'),
});

await ctx.plugin({
  name: 'system-prompt-fixture',
  inject: ['agents', 'sdkSessionActivation'],
  apply(scope) {
    const applySystemPrompt = installSystemPrompt(scope);
    const actions = {
      apply: applySystemPrompt,
      // Separate IPC messages never overlap here, so start all calls at once.
      overlap: (agent, prompts) => Promise.all(prompts.map(prompt => applySystemPrompt(agent, prompt))),
      plan: (agent, active) => { scope.get('planMode').set(agent, active); },
      compact: async agent => !!await scope.get('compaction').compactNow(agent, AbortSignal.timeout(20_000)),
      events: agent => agent.session.readEvents(),
    };
    process.on('message', async ({ key, action, sessionId, value }) => {
      const reply = { key };
      try { reply.result = await actions[action](scope.agents.get(sessionId), value); }
      catch (error) { reply.error = error.message; }
      process.send(reply);
    });
    process.send({ ready: true });
  },
});
process.once('disconnect', () => shutdown.interrupt(0));
