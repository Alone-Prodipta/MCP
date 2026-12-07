import express from 'express';
import dotenv from 'dotenv';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
dotenv.config();
const app = express();
const port = process.env.PORT||8000;
app.use(express.json());
app.use(cors());
function createMCPserver()
{
    const server= new McpServer({
      name: 'MCP Server',
      version: '1.0.0',
      description: 'MCP Server for handling requests',
      },{capabilities:{tools:{},resources:{},prompts:{}}});
      server.registerTool('create_post', {
        description: 'Create a new post',
        inputSchema: {
          
        },
        outputSchema: {
          
        }
      }, async ({title, content}) => {
        return {context:[{types:"text",text:JSON.stringify("Successfull",null,2)}]};
      });
      return server;
}
app.post('/mcp', async (req, res) => {
const mcpServer = createMCPserver();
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
