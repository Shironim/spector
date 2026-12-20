import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, GetPromptRequestSchema, McpError, type GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export const SPECTOR_INSTRUCTIONS = `Spector MCP Server — Physical Chrome CDP Visual Annotation & UI Forensics (6 tools).
Guidelines:
1. ATTACH MODES: Attach via spector_attach using cdp_url='http://localhost:9222' (default), 'auto' (isolated ephemeral port/profile per window), or 'shared' / SPECTOR_SHARED_CHROME=1 (1 shared Chromium process with isolated BrowserContext per window; optional session_id & headless). Developers can also launch a ready Chrome session via \`spector live\`.
2. POINT-AND-PROMPT FAST PATH: Whenever the user mentions an Alt+P pinned element ("this element", "compare these pins"), call spector_picker({ action: "get" }) first; after editing source, verify Before vs After diffs via spector_picker({ action: "verify" }).
3. LAYOUT, A11Y & CASCADE FORENSICS: Use spector_diagnose (default verbosity="compact") for overflow/clipping traps, WCAG 2.2 contrast & tiered touch targets (<24px error, 24-43px advisory), DOM->sourceFile mapping, CDP CSS cascade, multi-theme color_schemes, and session delta checks.
4. VISUAL CHECKS & TABS: Use spector_tabs to switch/navigate local routes (clear_logs_on_navigate defaults true), spector_interact for lightweight click/hover/scrollTo triggers, and spector_capture_screenshot for breakpoint & theme PNGs.`;

interface SpectorPromptDefinition<TShape extends Record<string, z.ZodTypeAny>> {
  name: string;
  title: string;
  description: string;
  argsSchema: TShape;
  render: (args: z.infer<z.ZodObject<TShape>>) => GetPromptResult;
}

const INSPECT_PINNED_UI_PROMPT: SpectorPromptDefinition<{
  includeHoverState: z.ZodOptional<z.ZodString>;
}> = {
  name: 'inspect-pinned-ui',
  title: 'Inspect Pinned UI Element',
  description: 'Retrieve Alt+P pinned Design Blueprint(s) and run targeted spector_diagnose forensics on the pinned element.',
  argsSchema: {
    includeHoverState: z
      .string()
      .optional()
      .describe('Pass "true" to extract CDP :hover pseudo-state deltas alongside the pinned blueprint.'),
  },
  render: ({ includeHoverState }) => {
    const hoverBool = includeHoverState?.trim().toLowerCase() === 'true';
    return {
      description: INSPECT_PINNED_UI_PROMPT.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Inspect the developer-pinned UI element(s):',
              `1. Call \`spector_picker\` with \`{ action: "get", include_hover_state: ${hoverBool} }\` to retrieve the Design Blueprint, CSS overrides, auto-forensics, and pin selector/sourceFile.`,
              '2. Call `spector_diagnose` with `{ selector: "<pinned-selector>", runtime_scope: "current-document" }` to inspect `cssCascade` and `targetLayout` for the pinned element (and pass `root_selector: "<modal-or-container-selector>"` if scoping the layout/a11y scan to an open modal or container) alongside runtime console/network health.',
              '3. Summarize root causes anchored to returned `sourceFile` and CSS properties before proposing edits.',
            ].join('\n'),
          },
        },
      ],
    };
  },
};

const AUDIT_RESPONSIVE_LAYOUT_PROMPT: SpectorPromptDefinition<{
  url: z.ZodOptional<z.ZodString>;
  breakpoints: z.ZodOptional<z.ZodString>;
}> = {
  name: 'audit-responsive-layout',
  title: 'Audit Responsive Layout & Themes',
  description: 'Run multi-breakpoint and light/dark UI forensics + screenshots across mobile, tablet, and desktop viewports.',
  argsSchema: {
    url: z.string().optional().describe('Optional local dev URL or route path to navigate to before auditing.'),
    breakpoints: z
      .string()
      .optional()
      .describe('Comma-separated breakpoint presets (e.g. "mobile,desktop" or "mobile,tablet,desktop").'),
  },
  render: ({ url, breakpoints }) => {
    const bpList = (breakpoints ?? 'mobile,desktop')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bpJson = JSON.stringify(bpList.length ? bpList : ['mobile', 'desktop']);
    const steps: string[] = [];
    if (url?.trim()) {
      steps.push(`1. Call \`spector_tabs\` with \`{ action: "navigate", url: ${JSON.stringify(url.trim())} }\` (attach first via \`spector_attach\` if needed).`);
    } else {
      steps.push('1. Call `spector_tabs({ action: "list" })` (or `spector_attach`) to confirm the active local dev tab.');
    }
    steps.push(
      `2. Call \`spector_diagnose\` with \`{ breakpoints: ${bpJson}, color_schemes: ["light", "dark"], runtime_scope: "current-document" }\` to surface overflow/clipping culprits, WCAG 2.2 contrast/touch-target failures, and console/network errors.`
    );
    steps.push(
      `3. Call \`spector_capture_screenshot\` with \`{ breakpoints: ${bpJson}, color_schemes: ["light", "dark"], hide_devtools_overlays: true }\` to visually verify layout and theme rendering.`
    );
    steps.push('4. Group findings by severity with CSS selectors and mapped `sourceFile` locations.');
    return {
      description: AUDIT_RESPONSIVE_LAYOUT_PROMPT.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: ['Perform a multi-breakpoint and light/dark responsive audit:', ...steps].join('\n'),
          },
        },
      ],
    };
  },
};

const VERIFY_UI_FIX_PROMPT: SpectorPromptDefinition<{
  pinId: z.ZodOptional<z.ZodString>;
}> = {
  name: 'verify-ui-fix',
  title: 'Verify UI Fix (Before vs After)',
  description: 'Verify a UI fix against the original Alt+P pin and re-run spector_diagnose delta comparison.',
  argsSchema: {
    pinId: z.string().optional().describe('Optional pin ID to verify (defaults to latest Target/Single pin).'),
  },
  render: ({ pinId }) => {
    const verifyArgs = pinId?.trim() ? `{ action: "verify", pin_id: ${JSON.stringify(pinId.trim())} }` : `{ action: "verify" }`;
    return {
      description: VERIFY_UI_FIX_PROMPT.description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Verify that UI edits resolved the issue with zero regressions:',
              `1. Call \`spector_picker\` with \`${verifyArgs}\` to compare Before vs After bounding rects (\`rectDelta\`), computed styles (\`styleChanges\`), and \`forensicsDelta\`.`,
              '2. Call `spector_diagnose({ runtime_scope: "current-document" })` to confirm zero new overflow, contrast, or runtime console/network errors in the session `delta`.',
              '3. Report exact resolved vs remaining items without claiming visual perfection beyond observed measurements.',
            ].join('\n'),
          },
        },
      ],
    };
  },
};

const SPECTOR_PROMPTS: Array<SpectorPromptDefinition<Record<string, z.ZodTypeAny>>> = [
  INSPECT_PINNED_UI_PROMPT,
  AUDIT_RESPONSIVE_LAYOUT_PROMPT,
  VERIFY_UI_FIX_PROMPT,
];

export function registerSpectorPrompts(server: McpServer): void {
  const promptMap = new Map<string, SpectorPromptDefinition<Record<string, z.ZodTypeAny>>>();

  for (const prompt of SPECTOR_PROMPTS) {
    promptMap.set(prompt.name, prompt);
    server.registerPrompt(
      prompt.name,
      {
        title: prompt.title,
        description: prompt.description,
        argsSchema: prompt.argsSchema,
      },
      (args) => prompt.render(args ?? {})
    );
  }

  // Override GetPromptRequestSchema to default omitted/null `params.arguments` to `{}` before Zod validation.
  // @modelcontextprotocol/sdk passes `request.params.arguments` (`undefined`) directly to Zod object parsing,
  // which rejects valid MCP clients invoking optional-arg prompts without an `arguments` object.
  server.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const prompt = promptMap.get(request.params.name);
    if (!prompt) {
      throw new McpError(ErrorCode.InvalidParams, `Prompt ${request.params.name} not found`);
    }
    const schema = z.object(prompt.argsSchema);
    const parsed = await schema.safeParseAsync(request.params.arguments ?? {});
    if (!parsed.success) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid arguments for prompt ${request.params.name}: ${parsed.error.message}`
      );
    }
    return prompt.render(parsed.data);
  });
}
