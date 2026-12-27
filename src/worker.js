// Private child process. Its stdin/stdout belong to the installed dsh SDK server.
// The separate Node IPC channel carries readiness and session-scoped controls.
import { resolve } from 'node:path';
import { fromHarness } from './installation.js';
import { sdkPatchFiles } from './profile.js';
import { redact } from './log.js';
import { guardWebBilling, webTools } from './v2/auth/web-billing.js';
import { recordCancel } from './v2/tool-cancel.js';

// The parent logs control failures, but the ACP client never sees this summary.
function errorSummary(error) {
  const value = redact(error);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const message = typeof value.message === 'string' ? value.message : JSON.stringify(value);
    return {
      name: String(value.name ?? 'Error'), message,
      ...(value.code !== undefined && { code: value.code }),
    };
  }
  return { name: 'Error', message: String(value) };
}

// Harness does not start if a .env file sets a name that it reserves, such as
// NODE_OPTIONS. Report the name, never the value, so the user can find the line.
// Stop at a space, because a value without its "=" counts as a part of the name.
async function reportRefusedEnv(error) {
  const [, path, name] = /: (.+) sets "([\w.%-]{1,100}).*", which only the launching environment may set/s
    .exec(error?.message) ?? [];
  if (!name) return;
  const reply = { type: 'refused-env', name, home: path !== resolve('.env') };
  await new Promise(done => process.send(reply, done));
}

const manifest = process.argv[2];
const useV2 = process.argv[3] === 'v2';
const teamwork = useV2 && process.argv.slice(4).includes('teamwork');
const autoCompact = useV2 && process.argv.slice(4).some(arg => /^auto-compact=(1|50|70|85|90)$/.test(arg));
// Start loading the SDK profile alongside the optional session modules.
const [boot, app, protocol, v2, records, sandbox, tools] = await Promise.all([
  fromHarness(manifest, 'dsh/profile-boot'),
  fromHarness(manifest, 'dsh-app-boot'),
  fromHarness(manifest, 'dsh-sdk-protocol'),
  useV2 ? import('./v2/worker.js') : undefined,
  useV2 && fromHarness(manifest, 'dsh-session-store'),
  teamwork && fromHarness(manifest, 'dsh-sandbox-policy'),
  useV2 && fromHarness(manifest, 'dsh-tools'),
]);
let environment;
try {
  environment = app.loadLayeredEnv('dsh');
} catch (error) {
  await reportRefusedEnv(error);
  throw error;
}
const { ctx, shutdown } = await boot.runProfile({
  profile: 'sdk',
  args: [],
  patchFiles: sdkPatchFiles(app.getDshRuntimeVersion(), {
    v2: useV2, questions: process.argv.slice(4).includes('questions'), teamwork, autoCompact,
  }),
  environment,
});

// The SDK's session.event is durable and only commits assistant/message after
// the step finishes. Supplement it on the SAME ordered pipe, before session/wait
// can resolve. This emitter is write-only, so it never takes over SDK stdin.
const events = new protocol.JsonRpcLineTransport(process.stdin, process.stdout);
// Only consult the public account state. Credentials and billing decisions
// stay inside Harness. Never retry an account failure on a paid API key.
const account = await ctx.get('deepseekAccount')?.getState();
const provider = account?.status === 'credential-stored' ? 'deepseek-account' : 'deepseek-official';
// Pin default web billing for this worker only. A Harness profile reload
// can restore the defaults, so check again before each web tool runs.
await guardWebBilling(ctx, provider);
await ctx.plugin({
  name: 't3-acp-live',
  inject: ['agents', 'sdkSessionActivation'],
  apply(scope) {
    scope.on('agent/assistant-stream', ({ agent, frame }) => {
      if (frame.type !== 'chunk') return;
      const { chunk } = frame;
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        events.notify('acp/delta', {
          sessionId: agent.session.id, type: chunk.type, text: chunk.text,
        });
      }
    });
    scope.on('tools/execute', async (exec, next) => {
      if (exec.agent && !exec.parent) {
        events.notify('acp/dispatch', { sessionId: exec.agent.session.id, callId: exec.callId });
      }
      if (webTools.has(exec.name)) await guardWebBilling(ctx, provider);
      return next();
    });
    const control = v2?.supplement(scope, events, provider, records, sandbox, {
      manifest, defineTool: tools?.defineTool, search: process.argv.slice(4).includes('history-search'),
    });
    const onMessage = async message => {
      if (message?.type === 'cancel') {
        const agent = scope.agents.get(message.sessionId);
        if (v2) recordCancel(agent, message.seen, records.appendPluginRecord);
        // Close admission first. Otherwise a child finishing during Stop can
        // post a completion message that starts a new turn on its parent.
        if (teamwork && agent) {
          void scope.get('subagents').drainDescendants([agent]).catch(() => shutdown.interrupt(1));
        }
        agent?.cancel({ kind: 'user' });
        return;
      }
      if (message?.type !== 'control') return;
      const reply = { type: 'control', key: message.key };
      try {
        if (message.action === 'discardUninserted') {
          const agent = scope.agents.get(message.sessionId);
          if (agent?.status !== 'idle') throw new Error('Expected an idle session');
          // ACP submits only one prompt to Harness at a time. On restart all
          // pending direct user input is stale. Preserve native context and jobs.
          const { inbox } = agent;
          for (const item of [...inbox.nextTurn, ...inbox.nextStep]) {
            if (item.source.kind === 'user' && (!message.messageId || message.messageId === item.id)) {
              inbox.remove(item.id);
            }
          }
        } else reply.result = await control(message);
      } catch (error) {
        reply.failed = true;
        reply.error = errorSummary(error);
      }
      if (process.connected) process.send(reply, () => {});
    };
    process.on('message', onMessage);
    scope.effect(() => () => process.off('message', onMessage));
    process.send({ type: 'ready', provider });
  },
});

process.once('disconnect', () => shutdown.interrupt(0));
if (!process.connected) shutdown.interrupt(0);
