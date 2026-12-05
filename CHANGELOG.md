# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.4.0] - 2026-12-05

### Added
- Cloudflare Worker entry (`src/worker.ts`, `wrangler.jsonc`). Stateless streamable HTTP: no MCP sessions and no storage. Clients send Canvas credentials in headers (`Authorization`/`X-Canvas-Token`, or `X-Canvas-Refresh-Token` + `X-Canvas-Client-Id` + `X-Canvas-Client-Secret`) on every request.
- Canvas domain allowlist, optional `MCP_ACCESS_KEY`, CORS for browser clients.
- `npm run credentials`: prints the credentials an MCP client must keep (from the token store or a new `--login`).
- Worker tests (`tests/worker.test.ts`).

### Changed
- Split the core (`src/server.ts`, no Node-only imports) from the Node entry (`src/index.ts`). Auth goes through a `CanvasAuthProvider`.
- Node streamable HTTP mode is stateless only. `MCP_HTTP_STATEFUL` is removed.
- A 401 can trigger more than one token refresh (Canvas cancels the old access token on each refresh).
- Errors are logged as messages only, so the `Authorization` header never goes into logs.
- Token refresh uses `fetch` instead of axios.

### Removed
- Home-lab-only files (`kb/`, old `dist/`, release scripts and fix notes).

## [Unreleased]

### Changed
- **Smaller `tools/list` payload** (~46.6 KB → ~16.1 KB by default)
  - Tools are grouped into `student`, `instructor` and `admin` toolsets, selected with `CANVAS_TOOLSETS`. **Only `student` is exposed by default**; set `CANVAS_TOOLSETS=all` to restore the previous tool list.
  - Removed the boilerplate sentences appended to every tool description
  - `include_raw` is only offered on tools that return lists
  - Annotations only include values that differ from MCP defaults
  - Shorter property descriptions on course create/update
- **Smaller tool results**: JSON is no longer pretty-printed, null fields are dropped (unless `include_raw`), and heavy Canvas `include[]` fields (syllabus body, rubrics, teachers) are no longer requested by list/get course and list assignment calls

### Fixed
- dotenv no longer writes its banner to stdout, which corrupted the stdio JSON-RPC stream
- Transport tests: mock client was missing `setOnUnauthorized`

## [2.2.3] - 2025-06-27

### Fixed
- **Course Creation Parameters Issue**: Fixed missing `restrict_enrollments_to_course_dates` and other Canvas course parameters in tool schemas
  - Added `restrict_enrollments_to_course_dates` parameter to `canvas_create_course` and `canvas_update_course` tools
  - Added missing course parameters: `is_public_to_auth_users`, `public_syllabus`, `public_syllabus_to_auth`, `public_description`
  - Added missing course settings: `allow_student_wiki_edits`, `allow_wiki_comments`, `allow_student_forum_attachments`
  - Added missing enrollment options: `open_enrollment`, `self_enrollment`
  - Added missing course metadata: `term_id`, `sis_course_id`, `integration_id`
  - Added missing course preferences: `hide_final_grades`, `apply_assignment_group_weights`, `time_zone`

### Technical Details
- Updated `canvas_create_course` inputSchema to include all parameters from `CreateCourseArgs` interface
- Updated `canvas_update_course` inputSchema to include all parameters from `UpdateCourseArgs` interface
- Fixed parameter filtering issue where MCP server was ignoring parameters not defined in inputSchema
- All course creation/update parameters now properly passed to Canvas API

### Impact
- Course date restrictions now work properly when `restrict_enrollments_to_course_dates: true` is set
- All Canvas course configuration options are now available through the MCP tools
- No breaking changes - fully backward compatible

### GitHub Issue
- Resolves: [#9 restrict_enrollments_to_course_dates not respected when creating Canvas courses](https://github.com/DMontgomery40/mcp-canvas-lms/issues/9)

## [2.2.2] - 2025-06-27

### Fixed
- **Critical MCP JSON Communication Fix**: Fixed console.log statements polluting stdout
  - Changed all debug logging from `console.log` to `console.error` in `src/client.ts`
  - Fixed tool execution logging in `src/index.ts` to use stderr
  - Resolved "Unexpected token 'C', '[Canvas API'... is not valid JSON" errors
  - MCP protocol now receives clean JSON communication over stdio
  - Eliminated the constant stream of JSON parsing errors (10 errors/second)

### Technical Details
- Fixed 4 console.log statements that were writing to stdout instead of stderr
- MCP requires pure JSON communication over stdio - any other output breaks parsing
- Debug logs now properly go to stderr (visible in logs but don't interfere with protocol)
- No functional changes - purely a communication protocol fix

### Impact
- **Complete elimination** of the JSON parsing error spam in Claude Desktop
- Canvas MCP server now works properly without communication errors
- Better debugging experience with clean error logs
- No breaking changes - fully backward compatible

## [2.2.1] - 2025-06-27

### Fixed
- **Critical JSON Parsing Error Fix**: Resolved "Unexpected token 'C', '!Canvas API...' is not valid JSON" error
  - Enhanced error response handling to properly process non-JSON responses from Canvas API
  - Added content-type checking to prevent JSON operations on HTML/text error responses
  - Improved error message formatting and truncation for long responses
  - Added graceful fallback for any JSON parsing failures
  - Enhanced logging for better debugging of Canvas API responses

### Technical Details
- Updated `src/client.ts` response interceptor with robust error handling
- Added type checking for Canvas API error responses (string vs object)
- Implemented proper handling of HTML error pages and plain text responses
- Added network error handling for requests with no response
- Improved debug logging showing status codes, content-types, and data types

### Impact
- Eliminates the "benign but drives people insane" JSON parsing errors
- Better error messages for debugging Canvas API issues
- No breaking changes - fully backward compatible
- Improved overall stability and error reporting

## [2.2.0] - Previous Release

### Added
- Comprehensive Canvas LMS MCP server implementation
- Full student functionality with assignments, courses, and submissions
- Account management capabilities
- Dashboard and calendar integration
- Discussion topics and announcements support
- File management and page access
- Grading and rubric support
- User profile management
- Extensive error handling and retry logic
- Comprehensive type definitions
