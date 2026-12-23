---
name: vcp-projectforge-dev
description: >-
  Guide for using VCPChat's official ProjectForge V5 central HTTP proxy MCP (pf_* and optional ts_*/tm_* topic tools).
  Use when inspecting, editing, searching, or coordinating code projects mounted in ProjectForge workspaces,
  while respecting mandatory single-signature rules, central database boundaries, and safe rollback/delete restrictions.
---

# ProjectForge V5 Central Proxy MCP Guide (`vcp-projectforge-dev`)

This skill outlines a safe workflow when Antigravity is paired with VCPChat's official **ProjectForge V5** MCP bridge (`ProjectForge/mcpbridge/server.cjs`, configured via `docs/projectforge.mcp.example.json`).

---

## 1. Prerequisites & Safety Boundaries

1. **VChat must be online**: ProjectForge V5 runs as a thin local stdio-to-HTTP proxy forwarding to VCPChat's central MCP endpoint (default port `5974`). If VCPChat is closed, `pf_*` calls fail to connect.
2. **Mandatory single signature on every `pf_*` call**:
   - Pass **exactly one** signature field (`maid`, `agent`, or `valet`) on every `pf_*` tool call, including read-only queries such as `pf_list_workspaces`, `pf_search`, and `pf_read_code`.
   - Never pass multiple signature fields at once (the bridge and server reject ambiguous calls).
3. **Strict parameter typing**: Pass clean camelCase JSON arguments without VCP chat-loop modifiers (`ink`, `archery`, etc.), and pass numeric fields as numbers rather than strings.
4. **Central database awareness**:
   - In V5, all MCP clients share VCPChat's central `projectforge.db` and workspace registry.
   - Treat the configured token as shared authentication, not per-client isolation: only edit workspaces and projects explicitly authorized for your current task.
5. **High-risk tool restrictions**:
   - Avoid calling destructive or rollback operations (`pf_rollback`, `pf_delete_projects`) unless explicitly authorized by the user; use read-only tools (`pf_search_history`, `pf_get_node_diff`) for auditing.
   - Never bypass a workspace boundary or read-only rejection with raw filesystem edits. Stop and report the exact error instead.
   - Never write tokens, API keys, or secret files into source trees or logs.

---

## 2. Standard 6-Step Development Loop

### Step 1: Verify workspace & project
- Call `pf_list_workspaces` (with your signature) to confirm the target workspace is mounted and enabled.
- Call `pf_list_projects` to reuse an existing `projectId`, or `pf_create_project` if starting a new tracked task.
- Optional: call `pf_register_work_topic` to associate the project with an authorized topic ID.
- Note path coordinates:
  - `pf_search` uses `path` relative to the **workspace root**.
  - Project-scoped tools (`pf_outline`, `pf_read_code`, `pf_edit_code`, `pf_create_file`) use `path` relative to the **project root**.

### Step 2: Progressive read-only discovery
- Start with `pf_search` / `pf_outline` / `pf_find_symbol` / `pf_references` to locate relevant lines before reading full files.
- Use `pf_read_code` on targeted ranges to keep context compact.
- Use `pf_federated_impact` when checking cross-workspace dependencies (read-only).

### Step 3: Atomic snapshot edits
- Apply code modifications via `pf_edit_code` (batching edits to the same file inside the `edits` array) or `pf_create_file`.
- Always provide a clear `reason` field.
- If an edit returns a disambiguation `ticketId`, resolve it with `pf_resolve_edit` rather than blindly retrying.
- If a write times out or disconnects, inspect `pf_get_project` / `pf_search_history` before retrying.

### Step 4: Sync Todo progress
- Keep task items current with `pf_update_todos` as milestones complete.

### Step 5: Verify via shell & diff
- Run tests, linters, or builds using your native terminal tools (when `enableBash` is disabled on the bridge).
- Inspect modified nodes with `pf_get_node_diff` to confirm edits are minimal and accurate.

### Step 6: Report & optional topic reply
- Record final verification evidence via `pf_submit_report`.
- When `enableTopic: true` is configured, read topic history progressively (`tm_list_topics` → `tm_outline_topic` → `tm_search_topic` → `tm_get_topic_content`) before sending concise status replies via `ts_reply_to_topic` (never blindly retry after timeout; check `tm_get_topic_content` first).

---

## 3. Common Pitfalls
- **Symlink fail-closed**: `pf_search` refuses directories containing symlinks/junctions; narrow `path` to a concrete real subdirectory.
- **Multi-edit symbol scope**: Inside `pf_edit_code`'s `edits` array, supply `symbol` on each item that needs symbol scoping.
- **Empty target replacement**: Passing `target` without `replace` deletes the matched snippet — always double-check edit payloads.
- **Offline VCPChat**: Confirm VCPChat is running and listening on the configured `port` if MCP requests fail to connect.
