import { describe, it, expect } from 'vitest';
import { postProcessAssertionsHook } from '../lib/pipelineHook';

// One assertion row: status equals <expected>.
const docWithStatusAssertion = (expected: string) => ({
  type: 'doc',
  content: [{
    type: 'assertions-table',
    attrs: { rows: [{ description: 'Status', field: 'status', operator: 'equals', expectedValue: expected, enabled: true }] },
  }],
});

const runHook = async (expected: string, extra: { replaceVariables?: (t: string) => Promise<string>; metadata?: Record<string, any> }) => {
  const responseState: any = { status: 409, statusText: 'Conflict', headers: [], body: '{}', contentType: 'application/json' };
  await postProcessAssertionsHook({
    requestState: { metadata: { editorDocument: docWithStatusAssertion(expected) } },
    responseState,
    metadata: extra.metadata ?? {},
    replaceVariables: extra.replaceVariables,
  });
  return responseState.metadata.assertionResults.results[0];
};

describe('variables in assertion values', () => {
  it('fills {{...}} with the replaceVariables the pipeline passes in (the CLI has no window.electron)', async () => {
    const result = await runHook('{{EXPECTED}}', {
      replaceVariables: async (t) => t.replace('{{EXPECTED}}', '409'),
    });
    expect(result.assertion.expectedValue).toBe('409');
    expect(result.passed).toBe(true);
  });

  it('fills {{data.<column>}} from the data row in metadata (the app passes it there)', async () => {
    const result = await runHook('{{data.expected_status}}', {
      metadata: { dataRow: { expected_status: '409' } },
    });
    expect(result.assertion.expectedValue).toBe('409');
    expect(result.passed).toBe(true);
  });
});
