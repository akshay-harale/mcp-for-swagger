#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosInstance } from 'axios';
import SwaggerParser from '@apidevtools/swagger-parser';

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:9000';
const API_SPEC_PATH = process.env.API_SPEC_PATH || '/v3/api-docs';

interface OpenAPIOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: any[];
  requestBody?: any;
  responses?: any;
}

interface MCPTool {
  name: string;
  description: string;
  inputSchema: any;
  method: string;
  path: string;
}

class SwaggerMCPServer {
  private server: Server;
  private axiosInstance: AxiosInstance;
  private tools: MCPTool[] = [];
  private apiSpec: any = null;

  constructor() {
    this.server = new Server(
      {
        name: 'swagger-server-mcp',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.axiosInstance = axios.create({
      baseURL: API_BASE_URL,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    this.setupHandlers();

    // Error handling
    this.server.onerror = (error) => console.error('[MCP Error]', error);
    process.on('SIGINT', async () => {
      await this.server.close();
      process.exit(0);
    });
  }

  private async loadOpenAPISpec() {
    try {
      console.error(`Loading OpenAPI spec from ${API_BASE_URL}${API_SPEC_PATH}`);
      const response = await this.axiosInstance.get(API_SPEC_PATH);
      this.apiSpec = await SwaggerParser.validate(response.data);
      console.error('OpenAPI spec loaded successfully');
      this.generateTools();
    } catch (error) {
      console.error('Failed to load OpenAPI spec:', error);
      throw error;
    }
  }

  private generateTools() {
    if (!this.apiSpec || !this.apiSpec.paths) {
      console.error('No API spec or paths found');
      return;
    }

    const apiPaths = Object.keys(this.apiSpec.paths).filter(path =>
      path.startsWith('/api/')
    );

    console.error(`Found ${apiPaths.length} API paths`);

    for (const path of apiPaths) {
      const pathItem = this.apiSpec.paths[path];

      for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
        const operation: OpenAPIOperation = pathItem[method];
        if (!operation) continue;

        const toolName = this.generateToolName(method, path, operation);
        const description = operation.summary || operation.description || `${method.toUpperCase()} ${path}`;
        const inputSchema = this.generateInputSchema(operation, path);

        this.tools.push({
          name: toolName,
          description,
          inputSchema,
          method: method.toUpperCase(),
          path,
        });

        console.error(`Generated tool: ${toolName} (${method.toUpperCase()} ${path})`);
      }
    }
  }

  private generateToolName(method: string, path: string, operation: OpenAPIOperation): string {
    if (operation.operationId) {
      return operation.operationId.replace(/[^a-zA-Z0-9_]/g, '_');
    }

    // Generate from path and method
    const pathParts = path.split('/').filter(p => p && !p.startsWith('{'));
    const action = method === 'post' ? 'create' : method === 'put' ? 'update' : method;
    const resource = pathParts[pathParts.length - 1];

    return `${action}_${resource}`.replace(/[^a-zA-Z0-9_]/g, '_');
  }

  private generateInputSchema(operation: OpenAPIOperation, path: string): any {
    const schema: any = {
      type: 'object',
      properties: {},
      required: [],
    };

    // Add path parameters
    const pathParams = path.match(/\{([^}]+)\}/g);
    if (pathParams) {
      for (const param of pathParams) {
        const paramName = param.slice(1, -1);
        schema.properties[paramName] = {
          type: 'string',
          description: `Path parameter: ${paramName}`,
        };
        schema.required.push(paramName);
      }
    }

    // Add query parameters
    if (operation.parameters) {
      for (const param of operation.parameters) {
        if (param.in === 'query') {
          schema.properties[param.name] = {
            type: param.schema?.type || 'string',
            description: param.description || param.name,
          };
          if (param.required) {
            schema.required.push(param.name);
          }
        }
      }
    }

    // Add request body schema
    if (operation.requestBody) {
      const content = operation.requestBody.content?.['application/json'];
      if (content?.schema) {
        const bodySchema = this.resolveSchema(content.schema);
        if (bodySchema.properties) {
          Object.assign(schema.properties, bodySchema.properties);
          if (bodySchema.required) {
            schema.required.push(...bodySchema.required);
          }
        }
      }
    }

    return schema;
  }

  private resolveSchema(schema: any): any {
    if (schema.$ref) {
      const refPath = schema.$ref.split('/').slice(1);
      let resolved = this.apiSpec;
      for (const part of refPath) {
        resolved = resolved[part];
      }
      return resolved || schema;
    }
    return schema;
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (this.tools.length === 0) {
        await this.loadOpenAPISpec();
      }

      return {
        tools: this.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = this.tools.find(t => t.name === request.params.name);
      if (!tool) {
        throw new McpError(
          ErrorCode.MethodNotFound,
          `Unknown tool: ${request.params.name}`
        );
      }

      try {
        const result = await this.executeTool(tool, request.params.arguments || {});
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        if (axios.isAxiosError(error)) {
          const errorMessage = error.response?.data?.message || error.message;
          return {
            content: [
              {
                type: 'text',
                text: `API Error: ${errorMessage}`,
              },
            ],
            isError: true,
          };
        }
        throw error;
      }
    });
  }

  private async executeTool(tool: MCPTool, args: any): Promise<any> {
    let url = tool.path;
    const body: any = {};
    const params: any = {};

    // Replace path parameters
    const pathParams = url.match(/\{([^}]+)\}/g);
    if (pathParams) {
      for (const param of pathParams) {
        const paramName = param.slice(1, -1);
        if (args[paramName]) {
          url = url.replace(param, args[paramName]);
        }
      }
    }

    // Separate body and query parameters
    for (const [key, value] of Object.entries(args)) {
      if (!url.includes(`{${key}}`)) {
        body[key] = value;
      }
    }

    const config: any = {
      method: tool.method,
      url,
    };

    if (tool.method === 'GET' || tool.method === 'DELETE') {
      config.params = body;
    } else {
      config.data = body;
    }

    const response = await this.axiosInstance.request(config);
    return response.data;
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('Swagger Server MCP server running on stdio');
  }
}

const server = new SwaggerMCPServer();
server.run().catch(console.error);
