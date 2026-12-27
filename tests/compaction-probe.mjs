// Optional integration probe: mount via --patch in an isolated Web profile.
// Insert this file as a Loader entry, with config.mode set to "installed"
// (or "removed" after uninstall) and config.dshPackage set to the installed
// DSH CLI's absolute package.json path. Disable session-title-llm in the
// overlay so auxiliary title requests do not enter the reply sequence.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const inject = ['appReady', 'appExit', 'agents', 'agentPresets', 'llm']

export function apply(ctx, config) {
  ctx.effect(() => ctx.appReady.onReady(() => {
    void verify(ctx, config).then(
      () => { console.log(`FREEHAND_COMPACTION_OK ${config.mode}`); ctx.appExit(0) },
      error => { console.error(error); ctx.appExit(1) },
    )
  }))
}

async function verify(ctx, { mode, dshPackage }) {
  const roster = await ctx.agentPresets.list()
  assert.equal(roster.some(row => row.id === 'freehand'), mode !== 'removed')
  if (mode === 'removed') return

  const requireDsh = createRequire(dshPackage)
  const { LlmAdapter, createUserMessage } = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-llm')))
  const prompt = 'Answer the current question once.'
  const old = 'Old evidence: the first stage shipped. '.repeat(3_400)
  const recent = 'Recent evidence: the second stage passed. '.repeat(3_400)
  const summary = 'The first stage shipped.'
  const overflow = { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'simulated overflow after streaming' } }

  async function run(name, replies, inputs, check) {
    class Adapter extends LlmAdapter {
      calls = []
      async resolveModel(provider, model) {
        return { provider, id: model, name: model, context: { contextWindow: 250_000 } }
      }
      async *stream(request) {
        const texts = request.messages.flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : []))
        const summarize = request.purpose === 'compaction'
        this.calls.push({ summarize, texts, cap: request.maxTokens })
        const reply = summarize ? { text: summary } : replies.shift()
        assert.ok(reply, `unexpected conversation attempt: ${name}`)
        const text = reply.text ?? 'One answer.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 3, cacheReadTokens: reply.pressure ?? 5000, outputTokens: 10 } }
        yield { type: 'finish', reason: reply.finish ?? { kind: 'stop' } }
      }
    }
    const adapter = new Adapter()
    const provider = `freehand-probe-${name}`
    ctx.llm.registerAdapter([provider], adapter)
    const handle = await ctx.agents.create({
      sessionId: randomUUID(),
      agentOptions: { provider, model: 'probe', maxTokens: 8192 },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    try {
      const { agent } = handle
      for (const text of inputs) {
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await agent.whenIdle()
      }
      const events = await agent.session.readEvents()
      assert.deepEqual(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user')
        .map(e => e.data.content[0].text), inputs)
      assert.equal(replies.length, 0)
      check(adapter.calls, events)
      console.log(`FREEHAND_CASE_OK ${name}`)
    } finally { await handle.dispose() }
  }

  await run('pressure', [{ pressure: 65_000 }, { pressure: 251_370 }, {}], [old, recent, prompt], (calls, events) => {
    assert.deepEqual(calls.map(c => c.summarize), [false, false, true, false])
    assert.ok(calls[3].texts.includes(recent), 'recent message was not retained verbatim')
    assert.ok(calls[3].texts.includes(prompt), 'current user question was lost')
    assert.ok(!calls[3].texts.includes(old), 'old message still sent verbatim')
    const compact = events.find(e => e.type === 'compaction/end')
    const firstReply = events.find(e => e.type === 'assistant/message' && e.data.turn === 3)
    assert.ok(compact && firstReply && compact.seq < firstReply.seq)
    assert.ok(!events.some(e => e.type === 'assistant/attempt'))
    assert.equal(events.at(-1).data.reason.kind, 'completed')
  })

  await run('overflow', [{}, { finish: overflow }, { finish: overflow }], ['Seed history.', prompt], (calls, events) => {
    assert.deepEqual(calls.map(c => c.summarize), [false, false, true, false])
    assert.equal(events.filter(e => e.type === 'assistant/attempt' && e.data.turn === 2).length, 2)
    assert.equal(events.filter(e => e.type === 'compaction/start').length, 1)
    assert.ok(!events.some(e => e.type === 'assistant/message' && e.data.turn === 2))
  })

  await run('normal-output-cap', [{ finish: { kind: 'max-tokens' } }], [prompt], (calls, events) => {
    assert.deepEqual(calls.map(c => [c.summarize, c.cap]), [[false, 8192]])
    assert.equal(events.at(-1).data.reason.kind, 'max-tokens')
    assert.ok(!events.some(e => e.type === 'assistant/attempt'))
  })

  // A single huge new prompt can lower the cap after the pre-step check, but
  // with no answered history there is nothing safe to summarize or resend.
  await run('lowered-cap-no-history', [{ finish: { kind: 'max-tokens' } }], ['x'.repeat(990_000)], (calls, events) => {
    assert.equal(calls.length, 1)
    assert.ok(calls[0].cap < 8192)
    assert.equal(events.at(-1).data.reason.kind, 'max-tokens')
    assert.ok(!events.some(e => e.type === 'assistant/attempt' || e.type === 'compaction/start'))
  })
}
