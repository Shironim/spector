import { describe, it } from 'bun:test';
import assert from 'node:assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSpectorServer } from '../../src/index.js';
import { CdpSessionManager } from '../../src/browser/cdp-session.js';
import { coreToolNames } from '../tool-contract.js';

describe('MCP Tool Registration & Wire-Level Protocol Contract (Spector Slim)', () => {
  it('registers exactly the 6 core tools with MCP annotations over real InMemoryTransport', async () => {
    const manager = new CdpSessionManager();
    const server = createSpectorServer(manager);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'spector-protocol-test', version: '1.0.0' });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      const names = tools.map(t => t.name).sort();
      assert.deepStrictEqual(names, coreToolNames);

      // Verify pruned/legacy tools are absent
      for (const removed of [
        'spector_navigate',
        'spector_get_dom_tree',
        'spector_preview_css',
        'spector_extract_tokens',
        'spector_list_tabs',
        'spector_select_tab'
      ]) {
        assert.ok(!names.includes(removed), `Pruned tool "${removed}" should not be registered`);
      }

      // Verify annotations exist on every tool
      for (const tool of tools) {
        assert.ok(tool.annotations, `Tool "${tool.name}" should declare MCP annotations`);
      }
      const diagnoseTool = tools.find(t => t.name === 'spector_diagnose');
      assert.strictEqual(diagnoseTool?.annotations?.readOnlyHint, true);

      // Verify MCP server instructions and 3 core prompts are exposed
      const instructions = client.getInstructions();
      assert.ok(instructions && instructions.includes('spector_picker'), 'Server should expose SPECTOR_INSTRUCTIONS');
      const { prompts } = await client.listPrompts();
      const promptNames = prompts.map(p => p.name).sort();
      assert.deepStrictEqual(promptNames, ['audit-responsive-layout', 'inspect-pinned-ui', 'verify-ui-fix']);
      const pickedPrompt = await client.getPrompt({ name: 'inspect-pinned-ui', arguments: { includeHoverState: 'true' } });
      assert.ok(JSON.stringify(pickedPrompt.messages).includes('spector_picker'));

      // Regression: MCP clients invoking optional-arg prompts without `arguments` must succeed (no -32602)
      for (const promptName of ['inspect-pinned-ui', 'audit-responsive-layout', 'verify-ui-fix']) {
        const omittedArgsPrompt = await client.getPrompt({ name: promptName });
        assert.ok(omittedArgsPrompt.messages.length > 0, `Prompt "${promptName}" should succeed with omitted arguments`);
        const emptyArgsPrompt = await client.getPrompt({ name: promptName, arguments: {} });
        assert.ok(emptyArgsPrompt.messages.length > 0, `Prompt "${promptName}" should succeed with empty arguments`);
      }

      // Verify unknown prompt still rejects with InvalidParams (-32602)
      await assert.rejects(
        () => client.getPrompt({ name: 'non-existent-prompt' }),
        /Prompt non-existent-prompt not found/
      );

      // Verify spector_picker(snapshot) defaults includeScreenshot to false unless explicitly true
      let receivedIncludeScreenshot: boolean | undefined;
      const origSnapshot = manager.snapshotSelector.bind(manager);
      manager.snapshotSelector = (async (opts: { selector: string; role?: any; note?: string; includeScreenshot?: boolean }) => {
        receivedIncludeScreenshot = opts.includeScreenshot;
        return {
          pin: {
            id: 'snap-1',
            role: opts.role ?? 'single',
            selectionMode: 'element',
            selector: opts.selector,
            url: 'http://localhost:5173',
            title: 'Test',
            tag: 'main',
            rect: { x: 0, y: 0, width: 100, height: 100 },
            styles: {},
            createdAt: new Date().toISOString(),
          },
        } as any;
      }) as typeof manager.snapshotSelector;
      try {
        await client.callTool({ name: 'spector_picker', arguments: { action: 'snapshot', selector: 'main' } });
        assert.strictEqual(receivedIncludeScreenshot, false, 'snapshot action should default includeScreenshot to false');
      } finally {
        manager.snapshotSelector = origSnapshot;
      }

      // Verify wire-level tool invocation when unattached returns structured fail-safe error
      const pickerRes = await client.callTool({ name: 'spector_picker', arguments: { action: 'get' } });
      assert.strictEqual(pickerRes.isError, true);
      const body = JSON.parse((pickerRes.content as Array<{ text: string }>)[0].text);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.data.code, 'BROWSER_NOT_ATTACHED');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
