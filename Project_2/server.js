import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import fs from "node:fs/promises";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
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
const webhookApp = express();
const PORT = process.env.PORT;
const WEBHOOK_PORT = Number(process.env.WEBHOOK_PORT || 8001);
const API_BASE = process.env.API_BASE;

// Gmail OAuth2 configuration
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID;
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET;
const GMAIL_REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN;
const GMAIL_SENDER_EMAIL = process.env.GMAIL_SENDER_EMAIL;

// WhatsApp Cloud API configuration
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || "v27.0";
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const WHATSAPP_APP_SECRET = process.env.WHATSAPP_APP_SECRET;

app.use(express.json());
webhookApp.use(
  express.json({
    verify: (req, res, buffer) => {
      req.rawBody = Buffer.from(buffer);
    },
  }),
);
app.use(cors());

function hasValidWhatsAppSignature(req) {
  const signature = req.get("x-hub-signature-256") || "";
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signature);
  if (!WHATSAPP_APP_SECRET || !match || !req.rawBody) return false;

  const expected = createHmac("sha256", WHATSAPP_APP_SECRET)
    .update(req.rawBody)
    .digest();
  const received = Buffer.from(match[1], "hex");
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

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
  if (!/^[1-9][0-9]{7,14}$/.test(normalizedPhone)) {
    throw new Error(
      "WhatsApp recipient must be an international phone number with country code",
    );
  }
  const messageText = text.trim();
  if (!messageText) {
    throw new Error("WhatsApp message text cannot be empty");
  }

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
        body: messageText,
      },
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const apiError = data?.error || {};
    const details = [
      apiError.type ? `type=${apiError.type}` : null,
      apiError.code != null ? `code=${apiError.code}` : null,
      apiError.error_subcode != null
        ? `subcode=${apiError.error_subcode}`
        : null,
      apiError.fbtrace_id ? `fbtrace_id=${apiError.fbtrace_id}` : null,
    ].filter(Boolean);
    const detailText = details.length ? `; ${details.join(", ")}` : "";
    const errMsg = apiError.message || response.statusText;
    throw new Error(
      `WhatsApp API error (${response.status}): ${errMsg}${detailText}`,
    );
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

  // Tool 3: Send a text message through WhatsApp Cloud API
  server.registerTool(
    "send_whatsapp_message",
    {
      description:
        "Send a text message to an international WhatsApp number through Meta WhatsApp Cloud API",
      inputSchema: {
        to: z
          .string()
          .trim()
          .regex(/^\+?[1-9][0-9]{7,14}$/)
          .describe("Recipient number with country code, e.g. +14155552671"),
        message: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .describe("Text message to send"),
      },
    },
    async ({ to, message }) => {
      const result = await sendViaWhatsApp({ to, text: message });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "accepted",
                messageId: result.messages?.[0]?.id,
                recipient: result.contacts?.[0]?.wa_id,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // Tool 4: Broadcast post text to both Gmail and WhatsApp simultaneously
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

// Meta calls this GET route to verify the webhook callback URL.
webhookApp.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const verifyToken = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    WHATSAPP_VERIFY_TOKEN &&
    verifyToken === WHATSAPP_VERIFY_TOKEN &&
    typeof challenge === "string"
  ) {
    return res.status(200).type("text/plain").send(challenge);
  }

  return res.sendStatus(403);
});

// Meta posts inbound-message and message-status notifications here.
webhookApp.post("/webhook/whatsapp", (req, res) => {
  if (!WHATSAPP_APP_SECRET) {
    return res.status(503).json({ error: "WHATSAPP_APP_SECRET is not configured" });
  }
  if (!hasValidWhatsAppSignature(req)) {
    return res.sendStatus(401);
  }

  for (const entry of req.body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const status of change.value?.statuses ?? []) {
        console.info(
          "WhatsApp message status:",
          JSON.stringify({
            messageId: status.id,
            status: status.status,
            timestamp: status.timestamp,
            errors: status.errors?.map((error) => ({
              code: error.code,
              title: error.title,
              details: error.error_data?.details,
            })),
          }),
        );
      }
    }
  }

  return res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`MCP server listening on port ${PORT}`);
});

webhookApp.listen(WEBHOOK_PORT, () => {
  console.log(`WhatsApp webhook listening on port ${WEBHOOK_PORT}`);
});
