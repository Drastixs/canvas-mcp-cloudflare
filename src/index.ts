#!/usr/bin/env node

// src/index.ts

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  Tool,
  isInitializeRequest
} from "@modelcontextprotocol/sdk/types.js";
import { CanvasClient } from "./client.js";
import * as dotenv from "dotenv";
import {
  CreateCourseArgs,
  UpdateCourseArgs,
  CreateAssignmentArgs,
  UpdateAssignmentArgs,
  SubmitGradeArgs,
  EnrollUserArgs,
  CanvasCourse,
  CanvasAssignmentSubmission,
  SubmitAssignmentArgs,
  FileUploadArgs,
  MCPServerConfig,
  CreateUserArgs,
  ListAccountCoursesArgs,
  ListAccountUsersArgs,
  CreateReportArgs,
  CanvasAPIError,
  type Toolset
} from "./types.js";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { type Readable, type Writable } from "node:stream";
import { type AddressInfo } from "node:net";
import { randomUUID, timingSafeEqual } from "node:crypto";
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { loadTokens, saveTokens, clearAccessToken, type StoredTokens } from './auth/token-store.js';
import { fetchMobileCredentials } from './auth/mobile-verify.js';
import { refreshAccessToken, RefreshTokenExpiredError } from './auth/token-refresh.js';
import { ensurePythonVenv } from './auth/setup-venv.js';
import { runPythonAuth } from './auth/python-auth.js';

// Enhanced tools list with all student-focused endpoints
const RAW_TOOLS: Tool[] = [
  // Authentication tools
  {
    name: "canvas_authenticate",
    description: "Authenticate with Canvas LMS via Microsoft SSO. Opens a browser for login. You should only need to run this once. If you have issues, go to Settings > Access Tokens in Canvas. Email and password are read from CANVAS_EMAIL and CANVAS_PASSWORD environment variables if not provided.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string", description: "University email address (optional — defaults to CANVAS_EMAIL env var)" },
        password: { type: "string", description: "University password (optional — defaults to CANVAS_PASSWORD env var)" }
      },
      required: []
    }
  },
  {
    name: "canvas_check_auth",
    description: "Check authentication status: whether tokens are stored, token age, user info, and domain.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },

  // Generic escape hatch: any Canvas REST endpoint the web app can reach
  {
    name: "canvas_api",
    description: "Call any Canvas REST API endpoint as the logged-in user (anything the web app can do). path is relative to /api/v1 (e.g. 'courses/123/pages/week-1') or absolute ('/api/graphql'). GET lists are auto-paginated. Non-GET methods need CANVAS_API_ALLOW_WRITES=true on the server. Use for endpoints without a dedicated tool.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"], description: "HTTP method (default GET)" },
        path: { type: "string", description: "Endpoint path, e.g. 'courses/123/modules?include[]=items'" },
        params: { type: "object", description: "Query string parameters" },
        body: { type: "object", description: "JSON body for POST/PUT" }
      },
      required: ["path"]
    }
  },

  // Health and system tools
  {
    name: "canvas_health_check",
    description: "Check the health and connectivity of the Canvas API",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },

  // Course management
  {
    name: "canvas_list_courses",
    description: "List all courses for the current user",
    inputSchema: {
      type: "object",
      properties: {
        include_ended: { type: "boolean", description: "Include ended courses" }
      },
      required: []
    }
  },
  {
    name: "canvas_get_course",
    description: "Get detailed information about a specific course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_create_course",
    description: "Create a new course in Canvas",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account to create the course in" },
        name: { type: "string", description: "Name of the course" },
        course_code: { type: "string", description: "Course code (e.g., CS101)" },
        start_at: { type: "string", description: "ISO 8601" },
        end_at: { type: "string", description: "ISO 8601" },
        license: { type: "string" },
        is_public: { type: "boolean" },
        is_public_to_auth_users: { type: "boolean" },
        public_syllabus: { type: "boolean" },
        public_syllabus_to_auth: { type: "boolean" },
        public_description: { type: "string" },
        allow_student_wiki_edits: { type: "boolean" },
        allow_wiki_comments: { type: "boolean" },
        allow_student_forum_attachments: { type: "boolean" },
        open_enrollment: { type: "boolean" },
        self_enrollment: { type: "boolean" },
        restrict_enrollments_to_course_dates: { type: "boolean" },
        term_id: { type: "number", description: "ID of the enrollment term" },
        sis_course_id: { type: "string" },
        integration_id: { type: "string" },
        hide_final_grades: { type: "boolean" },
        apply_assignment_group_weights: { type: "boolean" },
        time_zone: { type: "string" },
        syllabus_body: { type: "string", description: "Course syllabus content" }
      },
      required: ["account_id", "name"]
    }
  },
  {
    name: "canvas_update_course",
    description: "Update an existing course in Canvas",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course to update" },
        name: { type: "string", description: "New name for the course" },
        course_code: { type: "string", description: "New course code" },
        start_at: { type: "string", description: "ISO 8601" },
        end_at: { type: "string", description: "ISO 8601" },
        license: { type: "string" },
        is_public: { type: "boolean" },
        is_public_to_auth_users: { type: "boolean" },
        public_syllabus: { type: "boolean" },
        public_syllabus_to_auth: { type: "boolean" },
        public_description: { type: "string" },
        allow_student_wiki_edits: { type: "boolean" },
        allow_wiki_comments: { type: "boolean" },
        allow_student_forum_attachments: { type: "boolean" },
        open_enrollment: { type: "boolean" },
        self_enrollment: { type: "boolean" },
        restrict_enrollments_to_course_dates: { type: "boolean" },
        hide_final_grades: { type: "boolean" },
        apply_assignment_group_weights: { type: "boolean" },
        time_zone: { type: "string" },
        syllabus_body: { type: "string", description: "Updated syllabus content" }
      },
      required: ["course_id"]
    }
  },

  // Assignment management
  {
    name: "canvas_list_assignments",
    description: "List assignments for a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        include_submissions: { type: "boolean", description: "Include submission data" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_assignment",
    description: "Get detailed information about a specific assignment",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        assignment_id: { type: "number", description: "ID of the assignment" },
        include_submission: { type: "boolean", description: "Include user's submission data" }
      },
      required: ["course_id", "assignment_id"]
    }
  },
  {
    name: "canvas_create_assignment",
    description: "Create a new assignment in a Canvas course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        name: { type: "string", description: "Name of the assignment" },
        description: { type: "string", description: "Assignment description/instructions" },
        due_at: { type: "string", description: "Due date (ISO format)" },
        points_possible: { type: "number", description: "Maximum points possible" },
        submission_types: { 
          type: "array", 
          items: { type: "string" },
          description: "Allowed submission types"
        },
        allowed_extensions: {
          type: "array",
          items: { type: "string" },
          description: "Allowed file extensions for submissions"
        },
        published: { type: "boolean", description: "Whether the assignment is published" }
      },
      required: ["course_id", "name"]
    }
  },
  {
    name: "canvas_update_assignment",
    description: "Update an existing assignment",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        assignment_id: { type: "number", description: "ID of the assignment to update" },
        name: { type: "string", description: "New name for the assignment" },
        description: { type: "string", description: "New assignment description" },
        due_at: { type: "string", description: "New due date (ISO format)" },
        points_possible: { type: "number", description: "New maximum points" },
        published: { type: "boolean", description: "Whether the assignment is published" }
      },
      required: ["course_id", "assignment_id"]
    }
  },

  // Assignment groups
  {
    name: "canvas_list_assignment_groups",
    description: "List assignment groups for a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },

  // Submissions and grading
  {
    name: "canvas_get_submission",
    description: "Get submission details for an assignment",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        assignment_id: { type: "number", description: "ID of the assignment" },
        user_id: { type: "number", description: "ID of the user (optional, defaults to self)" }
      },
      required: ["course_id", "assignment_id"]
    }
  },
  {
    name: "canvas_submit_assignment",
    description: "Submit work for an assignment",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        assignment_id: { type: "number", description: "ID of the assignment" },
        submission_type: { 
          type: "string", 
          enum: ["online_text_entry", "online_url", "online_upload"],
          description: "Type of submission" 
        },
        body: { type: "string", description: "Text content for text submissions" },
        url: { type: "string", description: "URL for URL submissions" },
        file_ids: { 
          type: "array", 
          items: { type: "number" },
          description: "File IDs for file submissions" 
        }
      },
      required: ["course_id", "assignment_id", "submission_type"]
    }
  },
  {
    name: "canvas_submit_grade",
    description: "Submit a grade for a student's assignment (teacher only)",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        assignment_id: { type: "number", description: "ID of the assignment" },
        user_id: { type: "number", description: "ID of the student" },
        grade: { 
          oneOf: [
            { type: "number" },
            { type: "string" }
          ],
          description: "Grade to submit (number or letter grade)"
        },
        comment: { type: "string", description: "Optional comment on the submission" }
      },
      required: ["course_id", "assignment_id", "user_id", "grade"]
    }
  },

  // Files and uploads
  {
    name: "canvas_list_files",
    description: "List files in a course or folder",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        folder_id: { type: "number", description: "ID of the folder (optional)" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_file",
    description: "Get information about a specific file",
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "number", description: "ID of the file" }
      },
      required: ["file_id"]
    }
  },
  {
    name: "canvas_list_folders",
    description: "List folders in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },

  // Pages
  {
    name: "canvas_list_pages",
    description: "List pages in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_page",
    description: "Get content of a specific page",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        page_url: { type: "string", description: "URL slug of the page" }
      },
      required: ["course_id", "page_url"]
    }
  },

  // Calendar and due dates
  {
    name: "canvas_list_calendar_events",
    description: "List calendar events",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "Start date (ISO format)" },
        end_date: { type: "string", description: "End date (ISO format)" }
      },
      required: []
    }
  },
  {
    name: "canvas_get_upcoming_assignments",
    description: "Get upcoming assignment due dates",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of assignments to return" }
      },
      required: []
    }
  },

  // Dashboard
  {
    name: "canvas_get_dashboard",
    description: "Get user's dashboard information",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "canvas_get_dashboard_cards",
    description: "Get dashboard course cards",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },

  // Grades
  {
    name: "canvas_get_course_grades",
    description: "Get grades for a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_user_grades",
    description: "Get all grades for the current user",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },

  // User management
  {
    name: "canvas_get_user_profile",
    description: "Get current user's profile",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "canvas_update_user_profile",
    description: "Update current user's profile",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "User's name" },
        short_name: { type: "string", description: "User's short name" },
        bio: { type: "string", description: "User's bio" },
        title: { type: "string", description: "User's title" },
        time_zone: { type: "string", description: "User's time zone" }
      },
      required: []
    }
  },
  {
    name: "canvas_enroll_user",
    description: "Enroll a user in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        user_id: { type: "number", description: "ID of the user to enroll" },
        role: { 
          type: "string", 
          description: "Role for the enrollment (StudentEnrollment, TeacherEnrollment, etc.)" 
        },
        enrollment_state: { 
          type: "string",
          description: "State of the enrollment (active, invited, etc.)"
        }
      },
      required: ["course_id", "user_id"]
    }
  },

  // Modules
  {
    name: "canvas_list_modules",
    description: "List all modules in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_module",
    description: "Get details of a specific module",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        module_id: { type: "number", description: "ID of the module" }
      },
      required: ["course_id", "module_id"]
    }
  },
  {
    name: "canvas_list_module_items",
    description: "List all items in a module",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        module_id: { type: "number", description: "ID of the module" }
      },
      required: ["course_id", "module_id"]
    }
  },
  {
    name: "canvas_get_module_item",
    description: "Get details of a specific module item",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        module_id: { type: "number", description: "ID of the module" },
        item_id: { type: "number", description: "ID of the module item" }
      },
      required: ["course_id", "module_id", "item_id"]
    }
  },
  {
    name: "canvas_mark_module_item_complete",
    description: "Mark a module item as complete",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        module_id: { type: "number", description: "ID of the module" },
        item_id: { type: "number", description: "ID of the module item" }
      },
      required: ["course_id", "module_id", "item_id"]
    }
  },

  // Discussions
  {
    name: "canvas_list_discussion_topics",
    description: "List all discussion topics in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_discussion_topic",
    description: "Get details of a specific discussion topic",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        topic_id: { type: "number", description: "ID of the discussion topic" }
      },
      required: ["course_id", "topic_id"]
    }
  },
  {
    name: "canvas_post_to_discussion",
    description: "Post a message to a discussion topic",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        topic_id: { type: "number", description: "ID of the discussion topic" },
        message: { type: "string", description: "Message content" }
      },
      required: ["course_id", "topic_id", "message"]
    }
  },

  // Announcements
  {
    name: "canvas_list_announcements",
    description: "List all announcements in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },

  // Quizzes
  {
    name: "canvas_list_quizzes",
    description: "List all quizzes in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_quiz",
    description: "Get details of a specific quiz",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        quiz_id: { type: "number", description: "ID of the quiz" }
      },
      required: ["course_id", "quiz_id"]
    }
  },
  {
    name: "canvas_create_quiz",
    description: "Create a new quiz in a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        title: { type: "string", description: "Title of the quiz" },
        quiz_type: { type: "string", description: "Type of the quiz (e.g., graded)" },
        time_limit: { type: "number", description: "Time limit in minutes" },
        published: { type: "boolean", description: "Is the quiz published" },
        description: { type: "string", description: "Description of the quiz" },
        due_at: { type: "string", description: "Due date (ISO format)" }
      },
      required: ["course_id", "title"]
    }
  },
  {
    name: "canvas_start_quiz_attempt",
    description: "Start a new quiz attempt",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        quiz_id: { type: "number", description: "ID of the quiz" }
      },
      required: ["course_id", "quiz_id"]
    }
  },

  // Rubrics
  {
    name: "canvas_list_rubrics",
    description: "List rubrics for a course",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },
  {
    name: "canvas_get_rubric",
    description: "Get details of a specific rubric",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" },
        rubric_id: { type: "number", description: "ID of the rubric" }
      },
      required: ["course_id", "rubric_id"]
    }
  },

  // Conversations
  {
    name: "canvas_list_conversations",
    description: "List user's conversations",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "canvas_get_conversation",
    description: "Get details of a specific conversation",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "number", description: "ID of the conversation" }
      },
      required: ["conversation_id"]
    }
  },
  {
    name: "canvas_create_conversation",
    description: "Create a new conversation",
    inputSchema: {
      type: "object",
      properties: {
        recipients: { 
          type: "array", 
          items: { type: "string" },
          description: "Recipient user IDs or email addresses" 
        },
        body: { type: "string", description: "Message body" },
        subject: { type: "string", description: "Message subject" }
      },
      required: ["recipients", "body"]
    }
  },

  // Notifications
  {
    name: "canvas_list_notifications",
    description: "List user's notifications",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },

  // Syllabus
  {
    name: "canvas_get_syllabus",
    description: "Get course syllabus",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number", description: "ID of the course" }
      },
      required: ["course_id"]
    }
  },

  // Account Management
  {
    name: "canvas_get_account",
    description: "Get account details",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" }
      },
      required: ["account_id"]
    }
  },
  {
    name: "canvas_list_account_courses",
    description: "List courses for an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" },
        with_enrollments: { type: "boolean", description: "Include enrollment data" },
        published: { type: "boolean", description: "Only include published courses" },
        completed: { type: "boolean", description: "Include completed courses" },
        search_term: { type: "string", description: "Search term to filter courses" },
        sort: { type: "string", enum: ["course_name", "sis_course_id", "teacher", "account_name"], description: "Sort order" },
        order: { type: "string", enum: ["asc", "desc"], description: "Sort direction" }
      },
      required: ["account_id"]
    }
  },
  {
    name: "canvas_list_account_users",
    description: "List users for an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" },
        search_term: { type: "string", description: "Search term to filter users" },
        sort: { type: "string", enum: ["username", "email", "sis_id", "last_login"], description: "Sort order" },
        order: { type: "string", enum: ["asc", "desc"], description: "Sort direction" }
      },
      required: ["account_id"]
    }
  },
  {
    name: "canvas_create_user",
    description: "Create a new user in an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" },
        user: {
          type: "object",
          properties: {
            name: { type: "string", description: "Full name of the user" },
            short_name: { type: "string", description: "Short name of the user" },
            sortable_name: { type: "string", description: "Sortable name (Last, First)" },
            time_zone: { type: "string", description: "User's time zone" }
          },
          required: ["name"]
        },
        pseudonym: {
          type: "object",
          properties: {
            unique_id: { type: "string", description: "Unique login ID (email or username)" },
            password: { type: "string", description: "User's password" },
            sis_user_id: { type: "string", description: "SIS ID for the user" },
            send_confirmation: { type: "boolean", description: "Send confirmation email" }
          },
          required: ["unique_id"]
        }
      },
      required: ["account_id", "user", "pseudonym"]
    }
  },
  {
    name: "canvas_list_sub_accounts",
    description: "List sub-accounts for an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the parent account" }
      },
      required: ["account_id"]
    }
  },
  {
    name: "canvas_get_account_reports",
    description: "List available reports for an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" }
      },
      required: ["account_id"]
    }
  },
  {
    name: "canvas_create_account_report",
    description: "Generate a report for an account",
    inputSchema: {
      type: "object",
      properties: {
        account_id: { type: "number", description: "ID of the account" },
        report: { type: "string", description: "Type of report to generate" },
        parameters: { type: "object", description: "Report parameters" }
      },
      required: ["account_id", "report"]
    }
  }
];

type StructuredToolError = {
  status: "error";
  retryable: boolean;
  suggestion: string;
  message: string;
  code: "validation_error" | "canvas_api_error" | "unknown_tool" | "internal_error" | "auth_required" | "refresh_token_expired";
  tool: string;
};

type StreamableHttpRuntime = {
  sessions: Map<string, StreamableHTTPServerTransport>;
  httpServer: HttpServer;
};

const MAX_HTTP_SESSIONS = 64;

export const ALL_TOOLSETS: readonly Toolset[] = ["student", "instructor", "admin"];
const DEFAULT_TOOLSETS: readonly Toolset[] = ["student"];

// Tools that only work for teachers / account admins. Everything else is "student".
const TOOLSET_BY_TOOL: Record<string, Toolset> = {
  canvas_create_course: "instructor",
  canvas_update_course: "instructor",
  canvas_create_assignment: "instructor",
  canvas_update_assignment: "instructor",
  canvas_submit_grade: "instructor",
  canvas_enroll_user: "instructor",
  canvas_create_quiz: "instructor",
  canvas_get_account: "admin",
  canvas_list_account_courses: "admin",
  canvas_list_account_users: "admin",
  canvas_create_user: "admin",
  canvas_list_sub_accounts: "admin",
  canvas_get_account_reports: "admin",
  canvas_create_account_report: "admin"
};

const READ_ONLY_TOOL_PREFIXES = ["canvas_list_", "canvas_get_", "canvas_health_check", "canvas_check_auth"] as const;

// Tools whose result is an array, and therefore truncated unless include_raw=true.
const LIST_RESULT_TOOLS = new Set([
  "canvas_get_upcoming_assignments",
  "canvas_get_dashboard_cards",
  "canvas_get_course_grades",
  "canvas_get_account_reports"
]);

const LIST_PREVIEW_LIMIT = 5;

export function getToolset(toolName: string): Toolset {
  return TOOLSET_BY_TOOL[toolName] ?? "student";
}

export function parseToolsets(value: string | undefined): Toolset[] {
  const requested = (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  if (requested.length === 0) {
    return [...DEFAULT_TOOLSETS];
  }
  if (requested.includes("all")) {
    return [...ALL_TOOLSETS];
  }

  const unknown = requested.filter((entry) => !ALL_TOOLSETS.includes(entry as Toolset));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid CANVAS_TOOLSETS value(s): ${unknown.join(", ")}. Valid values: ${ALL_TOOLSETS.join(", ")}, all.`
    );
  }

  return ALL_TOOLSETS.filter((toolset) => requested.includes(toolset));
}

function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function returnsList(name: string): boolean {
  return name.startsWith("canvas_list_") || LIST_RESULT_TOOLS.has(name);
}

// Annotations only carry values that differ from the MCP spec defaults
// (readOnlyHint=false, destructiveHint=true, openWorldHint=true).
function buildToolAnnotations(toolName: string): Tool["annotations"] {
  return isReadOnlyTool(toolName) ? { readOnlyHint: true } : { destructiveHint: false };
}

function buildToolInputSchema(tool: Tool): Tool["inputSchema"] {
  const { properties = {}, required = [] } = tool.inputSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };

  const schemaProperties: Record<string, unknown> = { ...properties };
  if (returnsList(tool.name)) {
    schemaProperties.include_raw = {
      type: "boolean",
      description: `Return every item with all fields (default: first ${LIST_PREVIEW_LIMIT}, nulls omitted).`
    };
  }

  return {
    type: "object",
    properties: schemaProperties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false
  } as Tool["inputSchema"];
}

const DEFAULT_READ_ONLY_TOOLS = new Set([
  "canvas_api",
  "canvas_check_auth",
  "canvas_health_check",
  "canvas_list_courses",
  "canvas_get_course",
  "canvas_list_assignments",
  "canvas_get_assignment",
  "canvas_list_assignment_groups",
  "canvas_get_submission",
  "canvas_list_files",
  "canvas_get_file",
  "canvas_list_folders",
  "canvas_list_pages",
  "canvas_get_page",
  "canvas_list_calendar_events",
  "canvas_get_upcoming_assignments",
  "canvas_get_dashboard",
  "canvas_get_dashboard_cards",
  "canvas_get_course_grades",
  "canvas_get_user_grades",
  "canvas_get_user_profile",
  "canvas_list_modules",
  "canvas_get_module",
  "canvas_list_module_items",
  "canvas_get_module_item",
  "canvas_list_discussion_topics",
  "canvas_get_discussion_topic",
  "canvas_list_announcements",
  "canvas_list_quizzes",
  "canvas_get_quiz",
  "canvas_list_rubrics",
  "canvas_get_rubric",
  "canvas_list_conversations",
  "canvas_get_conversation",
  "canvas_list_notifications",
  "canvas_get_syllabus"
]);

const configuredToolAllowlist = (process.env.MCP_TOOL_ALLOWLIST ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const ENABLED_TOOL_NAMES = configuredToolAllowlist.length > 0
  ? new Set(configuredToolAllowlist)
  : DEFAULT_READ_ONLY_TOOLS;

const TOOLS: Tool[] = RAW_TOOLS.filter((tool) => ENABLED_TOOL_NAMES.has(tool.name)).map((tool) => ({
  ...tool,
  inputSchema: buildToolInputSchema(tool),
  annotations: buildToolAnnotations(tool.name)
}));

export function getToolsForToolsets(toolsets: readonly Toolset[]): Tool[] {
  return TOOLS.filter((tool) => toolsets.includes(getToolset(tool.name)));
}

// Drops null/undefined values so Canvas' many empty fields don't eat context.
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripNulls);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== null && entry !== undefined)
        .map(([key, entry]) => [key, stripNulls(entry)])
    );
  }
  return value;
}

export class CanvasMCPServer {
  private readonly server: Server;
  private readonly client: CanvasClient;
  private config: MCPServerConfig;
  private streamableHttpRuntime: StreamableHttpRuntime | undefined;
  private readonly tools: Tool[];
  private readonly toolNames: Set<string>;

  constructor(config: MCPServerConfig, client?: CanvasClient) {
    this.config = config;
    this.tools = getToolsForToolsets(config.toolsets ?? DEFAULT_TOOLSETS);
    this.toolNames = new Set(this.tools.map((tool) => tool.name));
    this.client = client ?? new CanvasClient(
      config.canvas.token,
      config.canvas.domain,
      {
        maxRetries: config.canvas.maxRetries,
        retryDelay: config.canvas.retryDelay
      }
    );

    // Wire up automatic token refresh on 401
    this.client.setOnUnauthorized(async () => {
      return this.handleTokenRefresh();
    });

    this.server = this.createProtocolServer();
  }

  // Each streamable-http session needs its own protocol server; stdio uses this.server.
  private createProtocolServer(): Server {
    const server = new Server(
      {
        name: this.config.name,
        version: this.config.version
      },
      {
        capabilities: {
          resources: {},
          tools: {}
        }
      }
    );

    this.setupHandlers(server);
    this.setupErrorHandling(server);
    return server;
  }

  private async handleTokenRefresh(): Promise<string | null> {
    const stored = loadTokens(this.config.canvas.domain);
    if (!stored?.refresh_token || !stored?.client_id || !stored?.client_secret) {
      console.error('[Auth] No refresh token available — re-authentication required.');
      return null;
    }

    try {
      console.error('[Auth] Access token expired. Refreshing...');
      const result = await refreshAccessToken({
        domain: this.config.canvas.domain,
        clientId: stored.client_id,
        clientSecret: stored.client_secret,
        refreshToken: stored.refresh_token,
      });

      saveTokens({
        ...stored,
        access_token: result.access_token,
        last_refreshed_at: new Date().toISOString(),
      });

      this.config.canvas.token = result.access_token;
      console.error('[Auth] Token refreshed successfully.');
      return result.access_token;
    } catch (error) {
      if (error instanceof RefreshTokenExpiredError) {
        console.error('[Auth] Refresh token expired or revoked. Re-authentication required.');
        clearAccessToken();
        this.config.canvas.token = undefined;
      }
      return null;
    }
  }

  private setupErrorHandling(server: Server): void {
    server.onerror = (error) => {
      console.error(`[${this.config.name} Error]`, error);
    };
  }

  // Compact JSON (no indentation) keeps tool results small; models don't need whitespace.
  private serializeToolOutput(payload: unknown, includeRaw: boolean): string {
    if (includeRaw) {
      return JSON.stringify(payload);
    }

    if (Array.isArray(payload)) {
      return JSON.stringify({
        count: payload.length,
        items: stripNulls(payload.slice(0, LIST_PREVIEW_LIMIT)),
        has_more: payload.length > LIST_PREVIEW_LIMIT
      });
    }

    return JSON.stringify(stripNulls(payload));
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof CanvasAPIError && typeof error.statusCode === "number") {
      return error.statusCode === 429 || error.statusCode >= 500;
    }

    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    return message.includes("timeout") || message.includes("temporarily") || message.includes("rate limit");
  }

  private toStructuredToolError(toolName: string, error: unknown): StructuredToolError {
    const message = error instanceof Error ? error.message : String(error);

    if (message.startsWith("Missing required field") || message.startsWith("Missing required fields")) {
      return {
        status: "error",
        retryable: false,
        suggestion: "Provide all required fields shown in tools/list inputSchema and retry.",
        message,
        code: "validation_error",
        tool: toolName
      };
    }

    if (message.startsWith("Unknown tool")) {
      return {
        status: "error",
        retryable: false,
        suggestion: "Call tools/list and use an exact tool name from that list.",
        message,
        code: "unknown_tool",
        tool: toolName
      };
    }

    if (error instanceof CanvasAPIError) {
      return {
        status: "error",
        retryable: this.isRetryable(error),
        suggestion: "Verify Canvas permissions, account/course IDs, and retry for transient Canvas failures.",
        message,
        code: "canvas_api_error",
        tool: toolName
      };
    }

    return {
      status: "error",
      retryable: this.isRetryable(error),
      suggestion: "Review input values and server logs, then retry.",
      message,
      code: "internal_error",
      tool: toolName
    };
  }

  private setupHandlers(server: Server): void {
    // List available resources
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      try {
        const courses = await this.client.listCourses();
        
        return {
          resources: [
            {
              uri: "canvas://health",
              name: "Canvas Health Status",
              description: "Health check and API connectivity status",
              mimeType: "application/json"
            },
            {
              uri: "courses://list",
              name: "All Courses",
              description: "List of all available Canvas courses",
              mimeType: "application/json"
            },
            ...courses.map((course: CanvasCourse) => ({
              uri: `course://${course.id}`,
              name: `Course: ${course.name}`,
              description: `${course.course_code} - ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `assignments://${course.id}`,
              name: `Assignments: ${course.name}`,
              description: `Assignments for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `modules://${course.id}`,
              name: `Modules: ${course.name}`,
              description: `Modules for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `discussions://${course.id}`,
              name: `Discussions: ${course.name}`,
              description: `Discussion topics for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `announcements://${course.id}`,
              name: `Announcements: ${course.name}`,
              description: `Announcements for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `quizzes://${course.id}`,
              name: `Quizzes: ${course.name}`,
              description: `Quizzes for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `pages://${course.id}`,
              name: `Pages: ${course.name}`,
              description: `Pages for ${course.name}`,
              mimeType: "application/json"
            })),
            ...courses.map((course: CanvasCourse) => ({
              uri: `files://${course.id}`,
              name: `Files: ${course.name}`,
              description: `Files for ${course.name}`,
              mimeType: "application/json"
            })),
            {
              uri: "dashboard://user",
              name: "User Dashboard",
              description: "User's Canvas dashboard information",
              mimeType: "application/json"
            },
            {
              uri: "profile://user",
              name: "User Profile",
              description: "Current user's profile information",
              mimeType: "application/json"
            },
            {
              uri: "calendar://upcoming",
              name: "Upcoming Events",
              description: "Upcoming assignments and events",
              mimeType: "application/json"
            }
          ]
        };
      } catch (error) {
        console.error('Error listing resources:', error);
        return { resources: [] };
      }
    });

    // Read resource content
    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const uri = request.params.uri;
      const [type, id] = uri.split("://");
      
      try {
        let content;
        
        switch (type) {
          case "canvas":
            if (id === "health") {
              content = await this.client.healthCheck();
            }
            break;
            
          case "courses":
            content = await this.client.listCourses();
            break;
            
          case "course":
            content = await this.client.getCourse(parseInt(id));
            break;
          
          case "assignments":
            content = await this.client.listAssignments(parseInt(id), true);
            break;
          
          case "modules":
            content = await this.client.listModules(parseInt(id));
            break;

          case "discussions":
            content = await this.client.listDiscussionTopics(parseInt(id));
            break;

          case "announcements":
            content = await this.client.listAnnouncements(id);
            break;
          
          case "quizzes":
            content = await this.client.listQuizzes(id);
            break;

          case "pages":
            content = await this.client.listPages(parseInt(id));
            break;

          case "files":
            content = await this.client.listFiles(parseInt(id));
            break;

          case "dashboard":
            if (id === "user") {
              content = await this.client.getDashboard();
            }
            break;

          case "profile":
            if (id === "user") {
              content = await this.client.getUserProfile();
            }
            break;

          case "calendar":
            if (id === "upcoming") {
              content = await this.client.getUpcomingAssignments();
            }
            break;
          
          default:
            throw new Error(`Unknown resource type: ${type}`);
        }

        return {
          contents: [{
            uri: request.params.uri,
            mimeType: "application/json",
            text: JSON.stringify(content)
          }]
        };
      } catch (error) {
        console.error(`Error reading resource ${uri}:`, error);
        return {
          contents: [{
            uri: request.params.uri,
            mimeType: "application/json",
            text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
          }]
        };
      }
    });

    // List available tools
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools
    }));

    // Handle tool calls with comprehensive error handling
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
        const includeRaw = rawArgs.include_raw === true;
        const { include_raw: _includeRaw, ...args } = rawArgs;
        const toolName = request.params.name;

        if (!ENABLED_TOOL_NAMES.has(toolName)) {
          throw new Error(`Tool is disabled by the server allowlist: ${toolName}`);
        }
        
        console.error(`[Canvas MCP] Executing tool: ${toolName}`);

        if (!this.toolNames.has(toolName)) {
          const toolset = TOOLS.some((tool) => tool.name === toolName) ? getToolset(toolName) : undefined;
          throw new Error(
            toolset
              ? `Unknown tool: ${toolName} (disabled; add "${toolset}" to CANVAS_TOOLSETS to enable it)`
              : `Unknown tool: ${toolName}`
          );
        }

        // Auth guard: block all tools except auth tools if no token
        const AUTH_EXEMPT_TOOLS = ['canvas_authenticate', 'canvas_check_auth'];
        if (!AUTH_EXEMPT_TOOLS.includes(toolName) && !this.config.canvas.token) {
          // Try loading from token store in case it was saved after startup
          const stored = loadTokens(this.config.canvas.domain);
          if (stored?.access_token) {
            this.client.updateToken(stored.access_token);
            this.config.canvas.token = stored.access_token;
          } else {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  code: "auth_required",
                  retryable: false,
                  message: "Not authenticated with Canvas. No access token available.",
                  suggestion: "Complete the administrator-provided interactive Canvas OAuth bootstrap.",
                  tool: toolName
                })
              }],
              isError: true
            };
          }
        }

        switch (toolName) {
          // Authentication tools
          case "canvas_authenticate": {
            const rawArgs = args as { email?: string; password?: string };
            const email = rawArgs.email || process.env.CANVAS_EMAIL;
            const password = rawArgs.password || process.env.CANVAS_PASSWORD;
            if (!email || !password) {
              throw new Error(
                "Missing credentials. Either pass email/password as arguments, or set CANVAS_EMAIL and CANVAS_PASSWORD environment variables."
              );
            }

            console.error('[Auth] Starting Canvas authentication flow...');
            console.error('[Auth] You should only have to run this once. If you have any issues, go to Settings > Access Tokens in Canvas.');

            // 1. Fetch mobile credentials
            const creds = await fetchMobileCredentials(this.config.canvas.domain);

            // 2. Ensure Python venv is ready
            const __filename = fileURLToPath(import.meta.url);
            const repoRoot = path.resolve(path.dirname(__filename), '..');
            const pythonPath = await ensurePythonVenv(repoRoot);

            // 3. Run Python auth script
            const scriptPath = path.join(repoRoot, 'auth', 'get_canvas_token.py');
            const tokens = await runPythonAuth({
              pythonPath,
              scriptPath,
              clientId: creds.client_id,
              clientSecret: creds.client_secret,
              domain: this.config.canvas.domain,
              email,
              password,
            });

            // 4. Save tokens
            saveTokens({
              canvas_domain: this.config.canvas.domain,
              access_token: tokens.access_token,
              refresh_token: tokens.refresh_token,
              client_id: creds.client_id,
              client_secret: creds.client_secret,
              obtained_at: new Date().toISOString(),
              last_refreshed_at: new Date().toISOString(),
              user: tokens.user,
            });

            // 5. Update the live client
            this.client.updateToken(tokens.access_token);
            this.config.canvas.token = tokens.access_token;

            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  status: "authenticated",
                  message: "Successfully authenticated with Canvas. You should only have to run this once. If you have any issues, go to Settings > Access Tokens in Canvas.",
                  user: tokens.user,
                })
              }]
            };
          }

          case "canvas_check_auth": {
            const stored = loadTokens(this.config.canvas.domain);
            const hasEnvToken = !!process.env.CANVAS_API_TOKEN;

            const status: Record<string, unknown> = {
              authenticated: !!this.config.canvas.token,
              domain: this.config.canvas.domain,
              token_source: hasEnvToken ? 'environment_variable' : (stored?.access_token ? 'token_store' : 'none'),
              has_refresh_token: !!stored?.refresh_token,
            };

            if (stored) {
              status.user = stored.user;
              status.obtained_at = stored.obtained_at;
              status.last_refreshed_at = stored.last_refreshed_at;
              const age = Date.now() - new Date(stored.last_refreshed_at).getTime();
              status.access_token_age_minutes = Math.round(age / 60000);
            }

            if (!this.config.canvas.token) {
              status.suggestion = 'Call canvas_authenticate to set up authentication (credentials are read from CANVAS_EMAIL/CANVAS_PASSWORD env vars). You should only have to do this once.';
            }

            return {
              content: [{ type: "text", text: JSON.stringify(status) }]
            };
          }

          case "canvas_api": {
            const { method = "GET", path, params, body } = args as {
              method?: string; path: string; params?: Record<string, unknown>; body?: unknown;
            };
            if (method.toUpperCase() !== "GET" && process.env.CANVAS_API_ALLOW_WRITES !== "true") {
              throw new Error("canvas_api is read-only on this server (set CANVAS_API_ALLOW_WRITES=true to allow POST/PUT/DELETE)");
            }
            const result = await this.client.rawRequest(method, path, params, body);
            return {
              content: [{ type: "text", text: JSON.stringify(stripNulls(result)) }]
            };
          }

          // Health check
          case "canvas_health_check": {
            const health = await this.client.healthCheck();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(health, includeRaw) }]
            };
          }

          // Course management
          case "canvas_list_courses": {
            const { include_ended = false } = args as { include_ended?: boolean };
            const courses = await this.client.listCourses(include_ended);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(courses, includeRaw) }]
            };
          }

          case "canvas_get_course": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const course = await this.client.getCourse(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(course, includeRaw) }]
            };
          }
          
          case "canvas_create_course": {
            const courseArgs = args as unknown as CreateCourseArgs;
            if (!courseArgs.account_id || !courseArgs.name) {
              throw new Error("Missing required fields: account_id and name");
            }
            const course = await this.client.createCourse(courseArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(course, includeRaw) }]
            };
          }
          
          case "canvas_update_course": {
            const updateArgs = args as unknown as UpdateCourseArgs;
            if (!updateArgs.course_id) {
              throw new Error("Missing required field: course_id");
            }
            const updatedCourse = await this.client.updateCourse(updateArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(updatedCourse, includeRaw) }]
            };
          }

          // Assignment management
          case "canvas_list_assignments": {
            const { course_id, include_submissions = false } = args as { 
              course_id: number; 
              include_submissions?: boolean 
            };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const assignments = await this.client.listAssignments(course_id, include_submissions);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(assignments, includeRaw) }]
            };
          }

          case "canvas_get_assignment": {
            const { course_id, assignment_id, include_submission = false } = args as { 
              course_id: number; 
              assignment_id: number;
              include_submission?: boolean;
            };
            if (!course_id || !assignment_id) {
              throw new Error("Missing required fields: course_id and assignment_id");
            }
            
            const assignment = await this.client.getAssignment(course_id, assignment_id, include_submission);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(assignment, includeRaw) }]
            };
          }
          
          case "canvas_create_assignment": {
            const assignmentArgs = args as unknown as CreateAssignmentArgs;
            if (!assignmentArgs.course_id || !assignmentArgs.name) {
              throw new Error("Missing required fields: course_id and name");
            }
            const assignment = await this.client.createAssignment(assignmentArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(assignment, includeRaw) }]
            };
          }
          
          case "canvas_update_assignment": {
            const updateAssignmentArgs = args as unknown as UpdateAssignmentArgs;
            if (!updateAssignmentArgs.course_id || !updateAssignmentArgs.assignment_id) {
              throw new Error("Missing required fields: course_id and assignment_id");
            }
            const updatedAssignment = await this.client.updateAssignment(updateAssignmentArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(updatedAssignment, includeRaw) }]
            };
          }

          case "canvas_list_assignment_groups": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const groups = await this.client.listAssignmentGroups(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(groups, includeRaw) }]
            };
          }

          // Submissions
          case "canvas_get_submission": {
            const { course_id, assignment_id, user_id } = args as { 
              course_id: number; 
              assignment_id: number;
              user_id?: number;
            };
            if (!course_id || !assignment_id) {
              throw new Error("Missing required fields: course_id and assignment_id");
            }
            
            const submission = await this.client.getSubmission(course_id, assignment_id, user_id || 'self');
            return {
              content: [{ type: "text", text: this.serializeToolOutput(submission, includeRaw) }]
            };
          }

          case "canvas_submit_assignment": {
            const submitArgs = args as unknown as SubmitAssignmentArgs;
            const { course_id, assignment_id, submission_type } = submitArgs;

            if (!course_id || !assignment_id || !submission_type) {
              throw new Error("Missing required fields: course_id, assignment_id, and submission_type");
            }

            const submission = await this.client.submitAssignment(submitArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(submission, includeRaw) }]
            };
          }
          
          case "canvas_submit_grade": {
            const gradeArgs = args as unknown as SubmitGradeArgs;
            if (!gradeArgs.course_id || !gradeArgs.assignment_id || 
                !gradeArgs.user_id || gradeArgs.grade === undefined) {
              throw new Error("Missing required fields for grade submission");
            }
            const submission = await this.client.submitGrade(gradeArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(submission, includeRaw) }]
            };
          }

          // Files
          case "canvas_list_files": {
            const { course_id, folder_id } = args as { course_id: number; folder_id?: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const files = await this.client.listFiles(course_id, folder_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(files, includeRaw) }]
            };
          }

          case "canvas_get_file": {
            const { file_id } = args as { file_id: number };
            if (!file_id) throw new Error("Missing required field: file_id");
            
            const file = await this.client.getFile(file_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(file, includeRaw) }]
            };
          }

          case "canvas_list_folders": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const folders = await this.client.listFolders(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(folders, includeRaw) }]
            };
          }

          // Pages
          case "canvas_list_pages": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const pages = await this.client.listPages(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(pages, includeRaw) }]
            };
          }

          case "canvas_get_page": {
            const { course_id, page_url } = args as { course_id: number; page_url: string };
            if (!course_id || !page_url) {
              throw new Error("Missing required fields: course_id and page_url");
            }
            
            const page = await this.client.getPage(course_id, page_url);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(page, includeRaw) }]
            };
          }

          // Calendar
          case "canvas_list_calendar_events": {
            const { start_date, end_date } = args as { start_date?: string; end_date?: string };
            const events = await this.client.listCalendarEvents(start_date, end_date);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(events, includeRaw) }]
            };
          }

          case "canvas_get_upcoming_assignments": {
            const { limit = 10 } = args as { limit?: number };
            const assignments = await this.client.getUpcomingAssignments(limit);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(assignments, includeRaw) }]
            };
          }

          // Dashboard
          case "canvas_get_dashboard": {
            const dashboard = await this.client.getDashboard();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(dashboard, includeRaw) }]
            };
          }

          case "canvas_get_dashboard_cards": {
            const cards = await this.client.getDashboardCards();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(cards, includeRaw) }]
            };
          }

          // User management
          case "canvas_get_user_profile": {
            const profile = await this.client.getUserProfile();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(profile, includeRaw) }]
            };
          }

          case "canvas_update_user_profile": {
            const profileData = args as Partial<{ name: string; short_name: string; bio: string; title: string; time_zone: string }>;
            const updatedProfile = await this.client.updateUserProfile(profileData);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(updatedProfile, includeRaw) }]
            };
          }

          case "canvas_enroll_user": {
            const enrollArgs = args as unknown as EnrollUserArgs;
            if (!enrollArgs.course_id || !enrollArgs.user_id) {
              throw new Error("Missing required fields: course_id and user_id");
            }
            const enrollment = await this.client.enrollUser(enrollArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(enrollment, includeRaw) }]
            };
          }

          // Grades
          case "canvas_get_course_grades": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");
            
            const grades = await this.client.getCourseGrades(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(grades, includeRaw) }]
            };
          }

          case "canvas_get_user_grades": {
            const grades = await this.client.getUserGrades();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(grades, includeRaw) }]
            };
          }

          // Modules
          case "canvas_list_modules": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const modules = await this.client.listModules(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(modules, includeRaw) }]
            };
          }

          case "canvas_get_module": {
            const { course_id, module_id } = args as { course_id: number; module_id: number };
            if (!course_id || !module_id) {
              throw new Error("Missing required fields: course_id and module_id");
            }

            const module = await this.client.getModule(course_id, module_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(module, includeRaw) }]
            };
          }

          case "canvas_list_module_items": {
            const { course_id, module_id } = args as { course_id: number; module_id: number };
            if (!course_id || !module_id) {
              throw new Error("Missing required fields: course_id and module_id");
            }

            const moduleItems = await this.client.listModuleItems(course_id, module_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(moduleItems, includeRaw) }]
            };
          }

          case "canvas_get_module_item": {
            const { course_id, module_id, item_id } = args as { course_id: number; module_id: number; item_id: number };
            if (!course_id || !module_id || !item_id) {
              throw new Error("Missing required fields: course_id, module_id, and item_id");
            }

            const moduleItem = await this.client.getModuleItem(course_id, module_id, item_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(moduleItem, includeRaw) }]
            };
          }

          case "canvas_mark_module_item_complete": {
            const { course_id, module_id, item_id } = args as { course_id: number; module_id: number; item_id: number };
            if (!course_id || !module_id || !item_id) {
              throw new Error("Missing required fields: course_id, module_id, and item_id");
            }

            await this.client.markModuleItemComplete(course_id, module_id, item_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput({ status: "ok" }, includeRaw) }]
            };
          }

          // Discussions and announcements
          case "canvas_list_discussion_topics": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const topics = await this.client.listDiscussionTopics(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(topics, includeRaw) }]
            };
          }

          case "canvas_get_discussion_topic": {
            const { course_id, topic_id } = args as { course_id: number; topic_id: number };
            if (!course_id || !topic_id) {
              throw new Error("Missing required fields: course_id and topic_id");
            }

            const topic = await this.client.getDiscussionTopic(course_id, topic_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(topic, includeRaw) }]
            };
          }

          case "canvas_post_to_discussion": {
            const { course_id, topic_id, message } = args as { course_id: number; topic_id: number; message: string };
            if (!course_id || !topic_id || !message) {
              throw new Error("Missing required fields: course_id, topic_id, and message");
            }

            const post = await this.client.postToDiscussion(course_id, topic_id, message);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(post, includeRaw) }]
            };
          }

          case "canvas_list_announcements": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const announcements = await this.client.listAnnouncements(String(course_id));
            return {
              content: [{ type: "text", text: this.serializeToolOutput(announcements, includeRaw) }]
            };
          }

          // Quizzes
          case "canvas_list_quizzes": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const quizzes = await this.client.listQuizzes(String(course_id));
            return {
              content: [{ type: "text", text: this.serializeToolOutput(quizzes, includeRaw) }]
            };
          }

          case "canvas_get_quiz": {
            const { course_id, quiz_id } = args as { course_id: number; quiz_id: number };
            if (!course_id || !quiz_id) {
              throw new Error("Missing required fields: course_id and quiz_id");
            }

            const quiz = await this.client.getQuiz(String(course_id), quiz_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(quiz, includeRaw) }]
            };
          }

          case "canvas_create_quiz": {
            const { course_id, ...quizData } = args as { course_id: number; title?: string; [key: string]: unknown };
            if (!course_id || !quizData.title) {
              throw new Error("Missing required fields: course_id and title");
            }

            const quiz = await this.client.createQuiz(course_id, quizData);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(quiz, includeRaw) }]
            };
          }

          case "canvas_start_quiz_attempt": {
            const { course_id, quiz_id } = args as { course_id: number; quiz_id: number };
            if (!course_id || !quiz_id) {
              throw new Error("Missing required fields: course_id and quiz_id");
            }

            const quizAttempt = await this.client.startQuizAttempt(course_id, quiz_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(quizAttempt, includeRaw) }]
            };
          }

          // Rubrics
          case "canvas_list_rubrics": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const rubrics = await this.client.listRubrics(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(rubrics, includeRaw) }]
            };
          }

          case "canvas_get_rubric": {
            const { course_id, rubric_id } = args as { course_id: number; rubric_id: number };
            if (!course_id || !rubric_id) {
              throw new Error("Missing required fields: course_id and rubric_id");
            }

            const rubric = await this.client.getRubric(course_id, rubric_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(rubric, includeRaw) }]
            };
          }

          // Conversations and notifications
          case "canvas_list_conversations": {
            const conversations = await this.client.listConversations();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(conversations, includeRaw) }]
            };
          }

          case "canvas_get_conversation": {
            const { conversation_id } = args as { conversation_id: number };
            if (!conversation_id) throw new Error("Missing required field: conversation_id");

            const conversation = await this.client.getConversation(conversation_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(conversation, includeRaw) }]
            };
          }

          case "canvas_create_conversation": {
            const { recipients, body, subject } = args as { recipients: string[]; body: string; subject?: string };
            if (!recipients || recipients.length === 0 || !body) {
              throw new Error("Missing required fields: recipients and body");
            }

            const conversation = await this.client.createConversation(recipients, body, subject);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(conversation, includeRaw) }]
            };
          }

          case "canvas_list_notifications": {
            const notifications = await this.client.listNotifications();
            return {
              content: [{ type: "text", text: this.serializeToolOutput(notifications, includeRaw) }]
            };
          }

          case "canvas_get_syllabus": {
            const { course_id } = args as { course_id: number };
            if (!course_id) throw new Error("Missing required field: course_id");

            const syllabus = await this.client.getSyllabus(course_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(syllabus, includeRaw) }]
            };
          }
          
          // Account Management
          case "canvas_get_account": {
            const { account_id } = args as { account_id: number };
            if (!account_id) throw new Error("Missing required field: account_id");
            
            const account = await this.client.getAccount(account_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(account, includeRaw) }]
            };
          }

          case "canvas_list_account_courses": {
            const accountCoursesArgs = args as unknown as ListAccountCoursesArgs;
            if (!accountCoursesArgs.account_id) {
              throw new Error("Missing required field: account_id");
            }
            
            const courses = await this.client.listAccountCourses(accountCoursesArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(courses, includeRaw) }]
            };
          }

          case "canvas_list_account_users": {
            const accountUsersArgs = args as unknown as ListAccountUsersArgs;
            if (!accountUsersArgs.account_id) {
              throw new Error("Missing required field: account_id");
            }
            
            const users = await this.client.listAccountUsers(accountUsersArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(users, includeRaw) }]
            };
          }

          case "canvas_create_user": {
            const createUserArgs = args as unknown as CreateUserArgs;
            if (!createUserArgs.account_id || !createUserArgs.user || !createUserArgs.pseudonym) {
              throw new Error("Missing required fields: account_id, user, and pseudonym");
            }
            
            const user = await this.client.createUser(createUserArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(user, includeRaw) }]
            };
          }

          case "canvas_list_sub_accounts": {
            const { account_id } = args as { account_id: number };
            if (!account_id) throw new Error("Missing required field: account_id");
            
            const subAccounts = await this.client.listSubAccounts(account_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(subAccounts, includeRaw) }]
            };
          }

          case "canvas_get_account_reports": {
            const { account_id } = args as { account_id: number };
            if (!account_id) throw new Error("Missing required field: account_id");
            
            const reports = await this.client.getAccountReports(account_id);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(reports, includeRaw) }]
            };
          }

          case "canvas_create_account_report": {
            const createReportArgs = args as unknown as CreateReportArgs;
            if (!createReportArgs.account_id || !createReportArgs.report) {
              throw new Error("Missing required fields: account_id and report");
            }
            
            const report = await this.client.createAccountReport(createReportArgs);
            return {
              content: [{ type: "text", text: this.serializeToolOutput(report, includeRaw) }]
            };
          }
          
          default:
            throw new Error(`Unknown tool: ${toolName}`);
        }
      } catch (error) {
        console.error(`Error executing tool ${request.params.name}:`, error);
        const structuredError = this.toStructuredToolError(request.params.name, error);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(structuredError)
          }],
          structuredContent: structuredError,
          isError: true
        };
      }
    });
  }

  private async parseHttpRequestBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxRequestBytes = this.getHttpConfig().maxRequestBytes;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxRequestBytes) {
        throw new Error("request_body_too_large");
      }
      chunks.push(buffer);
    }

    if (chunks.length === 0) {
      return undefined;
    }

    const rawBody = Buffer.concat(chunks).toString("utf8").trim();
    if (!rawBody) {
      return undefined;
    }

    return JSON.parse(rawBody);
  }

  private getHttpConfig() {
    return {
      host: this.config.transport?.http?.host ?? "127.0.0.1",
      port: this.config.transport?.http?.port ?? 3000,
      path: this.config.transport?.http?.path ?? "/mcp",
      statefulSession: this.config.transport?.http?.statefulSession ?? true,
      enableJsonResponse: this.config.transport?.http?.enableJsonResponse ?? true,
      allowedOrigins: this.config.transport?.http?.allowedOrigins ?? [],
      bearerToken: this.config.transport?.http?.bearerToken,
      maxRequestBytes: this.config.transport?.http?.maxRequestBytes ?? 1_048_576
    };
  }

  private hasValidBearerToken(req: IncomingMessage): boolean {
    const expected = this.getHttpConfig().bearerToken;
    if (!expected) return false;
    const provided = req.headers.authorization;
    if (!provided?.startsWith("Bearer ")) return false;
    const actual = provided.slice("Bearer ".length);
    const expectedBuffer = Buffer.from(expected);
    const actualBuffer = Buffer.from(actual);
    return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
  }

  private isAllowedOrigin(req: IncomingMessage): boolean {
    const { allowedOrigins } = this.getHttpConfig();
    if (allowedOrigins.length === 0) {
      return true;
    }

    const origin = req.headers.origin;
    if (!origin) {
      return true;
    }

    return allowedOrigins.includes(origin);
  }

  async connectStdio(stdin?: Readable, stdout?: Writable): Promise<void> {
    const transport = new StdioServerTransport(stdin, stdout);
    await this.server.connect(transport);
    console.error(`${this.config.name} running on stdio`);
  }

  async connectStreamableHttp(): Promise<void> {
    if (this.streamableHttpRuntime) {
      return;
    }

    const httpConfig = this.getHttpConfig();
    const sessions = new Map<string, StreamableHTTPServerTransport>();

    const requestHandler = async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        if (url.pathname !== httpConfig.path) {
          res.statusCode = 404;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "Not Found" }));
          return;
        }

        if (!this.hasValidBearerToken(req)) {
          res.statusCode = 401;
          res.setHeader("www-authenticate", "Bearer");
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }

        if (!this.isAllowedOrigin(req)) {
          res.statusCode = 403;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "Forbidden origin" }));
          return;
        }

        const method = req.method?.toUpperCase() ?? "GET";
        if (!["POST", "GET", "DELETE"].includes(method)) {
          res.statusCode = 405;
          res.setHeader("allow", "POST, GET, DELETE");
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "Method Not Allowed" }));
          return;
        }

        let parsedBody: unknown;
        if (method === "POST") {
          try {
            parsedBody = await this.parseHttpRequestBody(req);
          } catch (error) {
            res.statusCode = error instanceof Error && error.message === "request_body_too_large" ? 413 : 400;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "Invalid JSON body" }));
            return;
          }
        }

        if (!httpConfig.statefulSession) {
          // Stateless: a fresh server and transport per request, so restarts and
          // concurrent clients never see another client's session state.
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: httpConfig.enableJsonResponse
          });
          const server = this.createProtocolServer();
          res.on("close", () => {
            void transport.close();
            void server.close();
          });
          await server.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        const sessionHeader = req.headers["mcp-session-id"];
        const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
        let transport = sessionId ? sessions.get(sessionId) : undefined;

        if (!transport) {
          if (sessionId || method !== "POST" || !isInitializeRequest(parsedBody)) {
            res.statusCode = sessionId ? 404 : 400;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: sessionId ? "Session not found" : "Bad Request: no valid session ID provided"
                },
                id: null
              })
            );
            return;
          }

          const created = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            enableJsonResponse: httpConfig.enableJsonResponse,
            onsessioninitialized: (id) => {
              // Map iteration order is insertion order, so the first key is the oldest session.
              while (sessions.size >= MAX_HTTP_SESSIONS) {
                const oldest = sessions.keys().next().value as string;
                void sessions.get(oldest)?.close();
                sessions.delete(oldest);
              }
              sessions.set(id, created);
            }
          });
          created.onclose = () => {
            if (created.sessionId) {
              sessions.delete(created.sessionId);
            }
          };
          await this.createProtocolServer().connect(created);
          transport = created;
        }

        await transport.handleRequest(req, res, parsedBody);
      } catch (error) {
        console.error(`Error handling streamable-http request:`, error);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: "Internal server error"
              },
              id: null
            })
          );
        }
      }
    };

    const httpServer = createHttpServer((req, res) => {
      void requestHandler(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(httpConfig.port, httpConfig.host, () => resolve());
    });

    this.streamableHttpRuntime = { sessions, httpServer };
    console.error(
      `${this.config.name} running on streamable-http at http://${httpConfig.host}:${httpConfig.port}${httpConfig.path}`
    );
  }

  getStreamableHttpUrl(): string | undefined {
    if (!this.streamableHttpRuntime) {
      return undefined;
    }

    const httpConfig = this.getHttpConfig();
    const address = this.streamableHttpRuntime.httpServer.address();
    if (!address || typeof address === "string") {
      return undefined;
    }

    const info = address as AddressInfo;
    return `http://${httpConfig.host}:${info.port}${httpConfig.path}`;
  }

  async close(): Promise<void> {
    if (this.streamableHttpRuntime) {
      for (const transport of this.streamableHttpRuntime.sessions.values()) {
        await transport.close();
      }
      this.streamableHttpRuntime.sessions.clear();
      await new Promise<void>((resolve, reject) => {
        this.streamableHttpRuntime?.httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      this.streamableHttpRuntime = undefined;
    }

    await this.server.close();
  }

  async run(): Promise<void> {
    const mode = this.config.transport?.mode ?? "stdio";
    if (mode === "streamable-http") {
      await this.connectStreamableHttp();
      return;
    }

    await this.connectStdio();
  }
}

export function loadEnvironmentVariables(): void {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const envPaths = [
    ".env",
    "src/.env",
    path.join(__dirname, ".env"),
    path.join(process.cwd(), ".env"),
    path.join(__dirname, "..", ".env")
  ];

  let loaded = false;
  for (const envPath of envPaths) {
    const result = dotenv.config({ path: envPath, quiet: true });
    if (result.parsed) {
      console.error(`Loaded environment from: ${envPath}`);
      loaded = true;
      break;
    }
  }

  if (!loaded) {
    console.error("Warning: No .env file found");
  }
}

export function loadConfigFromEnvironment(env = process.env): MCPServerConfig {
  const domain = env.CANVAS_DOMAIN;

  if (!domain) {
    throw new Error(
      "Missing required environment variable: CANVAS_DOMAIN is required."
    );
  }

  // Token priority: env var > token store > undefined (auth required)
  let token = env.CANVAS_API_TOKEN;
  if (!token) {
    const stored = loadTokens(domain);
    token = stored?.access_token || undefined;
    if (token) {
      console.error('[Auth] Loaded access token from token store.');
    } else {
      console.error('[Auth] No access token found. Use canvas_authenticate tool to log in.');
    }
  }

  const transportMode = env.MCP_TRANSPORT === "streamable-http" ? "streamable-http" : "stdio";
  const bearerToken = env.MCP_BEARER_TOKEN?.trim();
  if (transportMode === "streamable-http" && !bearerToken) {
    throw new Error("MCP_BEARER_TOKEN is required for streamable-http transport.");
  }
  const allowedOrigins = (env.MCP_HTTP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return {
    name: "canvas-mcp-server",
    version: "2.3.0",
    toolsets: parseToolsets(env.CANVAS_TOOLSETS),
    canvas: {
      token,
      domain,
      maxRetries: parseInt(env.CANVAS_MAX_RETRIES || "3", 10),
      retryDelay: parseInt(env.CANVAS_RETRY_DELAY || "1000", 10),
      timeout: parseInt(env.CANVAS_TIMEOUT || "30000", 10)
    },
    logging: {
      level: (env.LOG_LEVEL as "debug" | "info" | "warn" | "error") || "info"
    },
    transport: {
      mode: transportMode,
      http: {
        host: env.MCP_HTTP_HOST || "127.0.0.1",
        port: parseInt(env.MCP_HTTP_PORT || "3000", 10),
        path: env.MCP_HTTP_PATH || "/mcp",
        statefulSession: (env.MCP_HTTP_STATEFUL || "true") !== "false",
        enableJsonResponse: (env.MCP_HTTP_JSON_RESPONSE || "true") !== "false",
        allowedOrigins,
        bearerToken,
        maxRequestBytes: parseInt(env.MCP_HTTP_MAX_REQUEST_BYTES || "1048576", 10)
      }
    }
  };
}

export async function main(): Promise<void> {
  loadEnvironmentVariables();

  let server: CanvasMCPServer | undefined;
  try {
    const config = loadConfigFromEnvironment(process.env);
    server = new CanvasMCPServer(config);

    const shutdown = async (signal: string) => {
      console.error(`Received ${signal}, shutting down...`);
      if (server) {
        await server.close();
      }
      process.exit(0);
    };

    process.on("SIGINT", () => {
      void shutdown("SIGINT");
    });
    process.on("SIGTERM", () => {
      void shutdown("SIGTERM");
    });

    await server.run();
  } catch (error) {
    console.error("Fatal error:", error);
    if (server) {
      await server.close().catch((closeError) => {
        console.error("Error while closing server:", closeError);
      });
    }
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
