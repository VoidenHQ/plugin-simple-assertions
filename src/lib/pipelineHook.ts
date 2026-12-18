/**
 * Post-processing hook for simple assertions
 * Executes assertions after response is received
 */

import {
  executeAssertions,
  type Assertion,
  type AssertionContext,
} from "./assertionEngine.js";

/**
 * Extract assertions from the request editor document
 */
/** Replace {{data.<column>}} with the row's value; other placeholders stay as written. */
function resolveDataVariables(text: string, row: Record<string, string>): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (match, reference: string) => {
    const name = reference.trim();
    if (!name.startsWith('data.')) return match;
    const column = name.slice('data.'.length);
    return Object.prototype.hasOwnProperty.call(row, column) ? row[column] : match;
  });
}

function extractAssertionsFromDoc(doc: any): Assertion[] {
  const assertions: Assertion[] = [];

  if (!doc || !doc.content) {
    return assertions;
  }

  // Recursively find assertion tables in the document
  function traverse(node: any) {
    if (node.type === "assertions-table") {
      // Extract table data
      const tableData = extractTableData(node);
      assertions.push(...tableData);
    }

    if (node.content && Array.isArray(node.content)) {
      node.content.forEach((child: any) => traverse(child));
    }
  }

  traverse(doc);
  return assertions;
}

/**
 * Extract assertion data from table node
 * Supports both new format (node.attrs.rows) and old format (node.content)
 */
function extractTableData(tableNode: any): Assertion[] {
  const assertions: Assertion[] = [];

  try {
    // 1. Check if using new format with attrs.rows
    if (tableNode.attrs && Array.isArray(tableNode.attrs.rows)) {
      const rows = tableNode.attrs.rows;

      for (const row of rows) {
        // Skip empty rows (all cells empty)
        if (!row.description && !row.field && !row.operator && !row.expectedValue) {
          continue;
        }

        // Skip disabled rows
        if (row.enabled === false) {
          continue;
        }

        assertions.push({
          description: row.description || '',
          field: row.field || '',
          operator: row.operator || 'equals',
          expectedValue: row.expectedValue || '',
          enabled: true, // Only enabled rows make it here
        });
      }

      return assertions;
    }

    // 2. Check if using direct row array in content (common in parser-generated docs)
    const table = Array.isArray(tableNode.content)
      ? tableNode.content.find((n: any) => n.type === "table" || n.type === "assertions-table")
      : null;

    if (!table) {
      return assertions;
    }

    const rows = (table as any).rows || table.content || [];

    // Process all rows
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      
      // Handle simplified row format: { row: [col1, col2, col3, col4], attrs: { disabled: false } }
      if (Array.isArray(row.row)) {
        if (row.attrs?.disabled === true) continue;
        const [description, field, operator, expectedValue] = row.row;
        if (!description && !field && !operator && !expectedValue) continue;

        assertions.push({
          description: String(description || '').trim(),
          field: String(field || '').trim(),
          operator: String(operator || 'equals').trim() || 'equals',
          expectedValue: String(expectedValue || '').trim(),
          enabled: true,
        });
        continue;
      }

      // Handle standard ProseMirror tableRow
      if (row.type !== "tableRow") continue;

      // Check if row is disabled via attrs.disabled
      if (row.attrs && row.attrs.disabled === true) {
        continue;
      }

      const cells = row.content || [];
      if (cells.length < 4) continue; // Need at least 4 columns

      // Column 1: Description
      const description = extractTextFromNode(cells[0]).trim();
      const field = extractTextFromNode(cells[1]).trim();
      const operator = extractTextFromNode(cells[2]).trim();
      const expectedValue = extractTextFromNode(cells[3]).trim();

      // Skip empty rows (all cells empty)
      if (!description && !field && !operator && !expectedValue) continue;

      // Check if row is enabled (5th column checkbox if exists) - legacy support
      const enabled = cells.length >= 5 ? extractCheckboxState(cells[4]) : true;

      // Skip disabled rows (legacy checkbox method)
      if (!enabled) continue;

      assertions.push({
        description,
        field,
        operator: operator || "equals", // Default to equals if not specified
        expectedValue,
        enabled: true, // Only enabled rows make it here
      });
    }
  } catch (error) {
    console.error("Error extracting assertions from table:", error);
  }

  return assertions;
}

/**
 * Extract text content from a ProseMirror node
 */
function extractTextFromNode(node: any): string {
  if (!node) return "";

  if (node.type === "text") {
    return node.text || "";
  }

  if (node.content && Array.isArray(node.content)) {
    return node.content.map((child: any) => extractTextFromNode(child)).join("");
  }

  return "";
}

/**
 * Extract checkbox state from a table cell
 */
function extractCheckboxState(cell: any): boolean {
  // Look for checkbox node in cell content
  if (!cell || !cell.content) return true;

  const checkboxNode = cell.content.find((n: any) => n.type === "checkbox");
  if (checkboxNode && checkboxNode.attrs) {
    return checkboxNode.attrs.checked !== false;
  }

  return true; // Default to enabled
}

/**
 * Post-processing hook function
 */
export async function postProcessAssertionsHook(context: any): Promise<void> {
  const { requestState, responseState, metadata } = context;

  try {
    // Get the request editor document from requestState.metadata (stored in pre-processing with expanded blocks)
    const requestDoc = requestState?.metadata?.editorDocument ||
                       metadata?.requestDocument ||
                       metadata?.editorDocument;

    if (!requestDoc) {
      return;
    }

    // Extract assertions from the document (linked blocks already expanded in pre-processing)
    const assertions = extractAssertionsFromDoc(requestDoc);

    if (assertions.length === 0) {
      return;
    }

    // Substitute variables in field paths and expected values: first
    // {{data.<column>}} from the current data row (the app passes it in
    // metadata), then environment/runtime variables. The CLI passes its own
    // replaceVariables, since it has no window.electron.
    const dataRow: Record<string, string> | undefined = metadata?.dataRow;
    const replaceVars = context.replaceVariables
      ?? (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.env?.replaceVariables;
    const substitute = async (text: string) => {
      let out = dataRow ? resolveDataVariables(text, dataRow) : text;
      if (replaceVars && out.includes('{{')) out = await replaceVars(out);
      return out;
    };
    for (const assertion of assertions) {
      if (assertion.expectedValue && assertion.expectedValue.includes('{{')) {
        assertion.expectedValue = await substitute(assertion.expectedValue);
      }
      if (assertion.field && assertion.field.includes('{{')) {
        assertion.field = await substitute(assertion.field);
      }
    }

    // Parse body from JSON string if needed — body.* field access requires an object
    let parsedBody = responseState.body;
    if (typeof parsedBody === 'string' && parsedBody.trim()) {
      try {
        parsedBody = JSON.parse(parsedBody);
      } catch {
        // Non-JSON body — keep as string
      }
    }

    // Build assertion context from response
    const assertionContext: AssertionContext = {
      response: {
        status: responseState.status,
        statusText: responseState.statusText,
        headers: responseState.headers || [],
        body: parsedBody,
        contentType: responseState.contentType,
        timing: responseState.timing,
      },
      // Headers actually sent with the request — RestApiResponseState
      // already carries these (populated by the platform alongside the
      // response), so requestHeader.<Name> assertions have real data to
      // check against.
      request: {
        headers: responseState.requestMeta?.headers || [],
      },
    };

    // Execute all assertions
    const results = executeAssertions(assertions, assertionContext);

    // Count passed/failed
    const passedAssertions = results.filter((r) => r.passed).length;
    const failedAssertions = results.filter((r) => !r.passed).length;

    // Store results in responseState.metadata for the response converter to pick up
    if (!responseState.metadata) {
      responseState.metadata = {};
    }

    responseState.metadata.assertionResults = {
      results,
      totalAssertions: assertions.length,
      passedAssertions,
      failedAssertions,
    };
  } catch (error) {
    console.error("[Simple Assertions] Error in post-process assertions hook:", error);
  }
}
