import express from 'express';
import dotenv from 'dotenv';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

dotenv.config({
  path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env'),
});
const app = express();
const port = process.env.PORT;
const API_BASE = process.env.API_BASE;
app.use(express.json());
app.use(cors());

function validatePostInput(args)
{
  if(!args.title || typeof args.title !== 'string')
  {
    return 'Invalid title';
  }
  if(!args.author || typeof args.author !== 'string')
  {
    return 'Invalid author';
  }
  if(!args.category || typeof args.category !== 'string')
  {
    return 'Invalid category';
  }
  if(!args.body || typeof args.body !== 'string')
  {
    return 'Body is required';
  }
  if(args.body.trim().length<50)
  {
    return 'Body must be at least 50 characters long';
  }
  return null;
}



function createMCPserver()
{
    const server= new McpServer({
      name: 'MCP Server',
      version: '1.0.0',
      description: 'MCP Server for handling requests',
      });
      server.registerTool('create_post', {
        description: 'Create a new post through the configured posts API',
        inputSchema: {
          title: z.string().min(5).describe('Post title, must be at least 5 characters long'),
          author: z.string().min(3).describe('Author name, min 3 characters long'),
          category: z.enum(['tech', 'finance', 'entertainment']).describe('Category'),
          body: z.string().min(50).describe('Post body, must be at least 50 characters long'),
        },
      }, async (args) => {
        const err= validatePostInput(args);
        if(err){
          throw new Error(`Invalid input: ${err}`);
        }
        if (!API_BASE) {
          throw new Error('API_BASE is not configured');
        }

        const response = await fetch(`${API_BASE}/posts`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: args.title.trim(),
            author: args.author.trim(),
            category: args.category,
            body: args.body.trim(),
          }),
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`Failed to create post: ${errorText}`);
        }

        const post = await response.json();
        return {
          content: [{ type: 'text', text: JSON.stringify('Successful', null, 2) }],
        };
      });
      return server;
}
const mcpServer = createMCPserver();
app.post('/mcp', async (req, res) => {
const transport= new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
res.on("close",()=>{
  transport.close();
  mcpServer.close();
});
try
{
  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
catch(error)
{
  console.error('Error handling MCP request:', error);
  if (!res.headersSent) {
    res.status(500).json({error: 'Failed to handle MCP request'});
  }
}});
app.get('/mcp', (req, res) => {
  res.send('MCP server is running');
});
app.listen(port, () => {
  console.log(`MCP server listening on port ${port}`)
})
