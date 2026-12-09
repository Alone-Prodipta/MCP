import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { google } from "googleapis";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({
  path: path.join(__dirname, ".env"),
});

const app = express();
const PORT = process.env.PORT;
const API_BASE = process.env.API_BASE;

// Gmail OAuth2 configuration
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID;
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const GMAIL_REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN;
const GMAIL_SENDER_EMAIL = process.env.GMAIL_SENDER_EMAIL;

// WhatsApp Cloud API configuration
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || "v21.0";

app.use(express.json());
app.use(cors());

/**
 * Helper: Send an email via Gmail REST API (OAuth2)
 */
async function sendViaGmail({ to, subject, text }) {
  if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET || !GMAIL_REFRESH_TOKEN) {
    throw new Error("Missing Gmail OAuth2 credentials in .env");
  }

  const oauth2Client = new google.auth.OAuth2(
    GMAIL_CLIENT_ID,
    GMAIL_CLIENT_SECRET,
  );
  oauth2Client.setCredentials({ refresh_token: GMAIL_REFRESH_TOKEN });

  const gmail = google.gmail({ version: "v1", auth: oauth2Client });

  const headers = [
    GMAIL_SENDER_EMAIL ? `From: ${GMAIL_SENDER_EMAIL}` : null,
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "MIME-Version: 1.0",
  ].filter(Boolean);

  const rawMessage = [...headers, "", text].join("\r\n");
  const encodedMessage = Buffer.from(rawMessage)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const res = await gmail.users.messages.send({
    userId: "me",
    requestBody: {
      raw: encodedMessage,
    },
  });

  return res.data;
}

/**
 * Helper: Send a text message via Meta WhatsApp Cloud API
 */
async function sendViaWhatsApp({ to, text }) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error("Missing WhatsApp Cloud API credentials in .env");
  }

  const normalizedPhone = to.replace(/[^0-9]/g, "");
  const url = `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalizedPhone,
      type: "text",
      text: {
        preview_url: false,
        body: text,
      },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.error?.message || response.statusText;
    throw new Error(`WhatsApp API error (${response.status}): ${errMsg}`);
  }

  return data;
}

/**
 * Factory: Creates a fresh McpServer instance with all registered tools.
 * Creating a clean server per stateless HTTP request prevents shared-instance
 * teardown bugs when individual HTTP connections close.
 */
function createMcpServer() {
  const server = new McpServer({
    name: "vscode-post-broadcaster",
    version: "1.0.0",
  });

  // Tool 1: Read a post file from your local workspace (e.g., post.txt)
  server.registerTool(
    "read_post_file",
    {
      description:
        "Read the text content of a post file from the local filesystem",
      inputSchema: {
        filePath: z
          .string()
          .min(1)
          .describe(
            "Absolute or project-relative path to the .txt or .md file",
          ),
      },
    },
    async ({ filePath }) => {
      const resolvedPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(__dirname, filePath);

      const content = await fs.readFile(resolvedPath, "utf-8");
      return {
        content: [{ type: "text", text: content }],
      };
    },
  );

  // Tool 2: Create a post via your existing REST API (cleaned up from original server.js)
  server.registerTool(
    "create_post",
    {
      description: "Create a new post through the configured posts API",
      inputSchema: {
        title: z
          .string()
          .trim()
          .min(5)
          .describe("Post title (min 5 characters)"),
        author: z
          .string()
          .trim()
          .min(3)
          .describe("Author name (min 3 characters)"),
        category: z
          .enum(["tech", "finance", "entertainment"])
          .describe("Post category"),
        body: z
          .string()
          .trim()
          .min(50)
          .describe("Post body (min 50 characters)"),
      },
    },
    async ({ title, author, category, body }) => {
      if (!API_BASE) {
        throw new Error("API_BASE is not configured in .env");
      }

      const response = await fetch(`${API_BASE}/posts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, author, category, body }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `Failed to create post (${response.status}): ${errorText}`,
        );
      }

      const post = await response.json();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "Successful", post }, null, 2),
          },
        ],
      };
    },
  );

  // Tool 3: Broadcast post text to both Gmail and WhatsApp simultaneously
  server.registerTool(
    "send_post_to_gmail_and_whatsapp",
    {
      description:
        "Send post text (either passed directly or read from filePath) to both Gmail and WhatsApp at the same time",
      inputSchema: {
        subject: z.string().trim().min(1).describe("Gmail subject line"),
        emailTo: z.string().email().describe("Recipient Gmail address"),
        whatsappTo: z
          .string()
          .min(8)
          .describe(
            "Recipient WhatsApp number with country code (e.g., 919876543210)",
          ),
        postText: z
          .string()
          .optional()
          .describe(
            "Direct text content of the post (optional if filePath is provided)",
          ),
        filePath: z
          .string()
          .optional()
          .describe("Path to a .txt or .md post file to read and send"),
      },
    },
    async ({ subject, emailTo, whatsappTo, postText, filePath }) => {
      let messageBody = postText?.trim();

      if (!messageBody && filePath) {
        const resolvedPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(__dirname, filePath);
        messageBody = (await fs.readFile(resolvedPath, "utf-8")).trim();
      }

      if (!messageBody) {
        throw new Error(
          "Provide either non-empty postText or a valid filePath.",
        );
      }

      const [gmailResult, whatsappResult] = await Promise.allSettled([
        sendViaGmail({ to: emailTo, subject, text: messageBody }),
        sendViaWhatsApp({ to: whatsappTo, text: messageBody }),
      ]);

      const report = {
        gmail:
          gmailResult.status === "fulfilled"
            ? { status: "sent", messageId: gmailResult.value.id }
            : {
                status: "failed",
                error:
                  gmailResult.reason?.message || String(gmailResult.reason),
              },
        whatsapp:
          whatsappResult.status === "fulfilled"
            ? { status: "sent", response: whatsappResult.value }
            : {
                status: "failed",
                error:
                  whatsappResult.reason?.message ||
                  String(whatsappResult.reason),
              },
      };

      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
      };
    },
  );

  return server;
}

// Stateless Streamable HTTP MCP endpoint
app.post("/mcp", async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to handle MCP request" });
    }
  }
});

// Method not allowed for GET/DELETE in stateless mode per Streamable HTTP spec
app.get("/mcp", (req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed in stateless HTTP mode.",
    },
    id: null,
  });
});

// Simple health check route
app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "mcp-server" });
});

app.listen(PORT, () => {
  console.log(`MCP server listening on port ${PORT}`);
});
