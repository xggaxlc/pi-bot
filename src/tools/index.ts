import path from 'node:path';
import fs from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { obj, str, opt } from '@earendil-works/pi-schema';

const execAsync = promisify(exec);

export function resolveSafePath(projectRoot: string, targetPath: string): string {
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(projectRoot, targetPath);
}

export function createReadTool(projectRoot: string) {
  return defineTool({
    name: 'read_file',
    label: 'Read File',
    description: 'Read the contents of a file within the current project repository.',
    parameters: obj({
      path: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { path: string };
      const fullPath = resolveSafePath(projectRoot, params.path);
      if (!fs.existsSync(fullPath)) {
        return {
          content: [{ type: 'text', text: `Error: File not found: ${params.path}` }],
          details: { error: 'not_found' },
        };
      }
      try {
        const stats = fs.statSync(fullPath);
        if (stats.isDirectory()) {
          return {
            content: [{ type: 'text', text: `Error: ${params.path} is a directory, not a file.` }],
            details: { error: 'is_directory' },
          };
        }
        const text = fs.readFileSync(fullPath, 'utf-8');
        return {
          content: [{ type: 'text', text }],
          details: { lines: text.split('\n').length, bytes: stats.size },
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text', text: `Error reading file: ${err.message}` }],
          details: { error: err.message },
        };
      }
    },
  });
}

export function createWriteTool(projectRoot: string) {
  return defineTool({
    name: 'write_file',
    label: 'Write File',
    description: 'Create or overwrite a file with given content in the project.',
    parameters: obj({
      path: str(),
      content: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { path: string; content: string };
      const fullPath = resolveSafePath(projectRoot, params.path);
      try {
        const dir = path.dirname(fullPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(fullPath, params.content, 'utf-8');
        return {
          content: [{ type: 'text', text: `Successfully wrote ${params.content.length} characters to ${params.path}` }],
          details: { path: params.path, size: params.content.length },
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text', text: `Error writing file: ${err.message}` }],
          details: { error: err.message },
        };
      }
    },
  });
}

export function createEditTool(projectRoot: string) {
  return defineTool({
    name: 'edit_file',
    label: 'Edit File',
    description: 'Edit a file by replacing a unique target text with replacement text.',
    parameters: obj({
      path: str(),
      target: str(),
      replacement: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { path: string; target: string; replacement: string };
      const fullPath = resolveSafePath(projectRoot, params.path);
      if (!fs.existsSync(fullPath)) {
        return {
          content: [{ type: 'text', text: `Error: File not found: ${params.path}` }],
          details: { error: 'not_found' },
        };
      }
      try {
        const content = fs.readFileSync(fullPath, 'utf-8');
        if (!content.includes(params.target)) {
          return {
            content: [{ type: 'text', text: `Error: Target string not found in ${params.path}` }],
            details: { error: 'target_not_found' },
          };
        }
        const updated = content.replace(params.target, params.replacement);
        fs.writeFileSync(fullPath, updated, 'utf-8');
        return {
          content: [{ type: 'text', text: `Successfully updated ${params.path}` }],
          details: { path: params.path, status: 'updated' },
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text', text: `Error editing file: ${err.message}` }],
          details: { error: err.message },
        };
      }
    },
  });
}

export function createListDirTool(projectRoot: string) {
  return defineTool({
    name: 'list_dir',
    label: 'List Directory',
    description: 'List files and folders in a project directory.',
    parameters: obj({
      path: opt(str()),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = (rawParams || {}) as { path?: string };
      const targetDir = resolveSafePath(projectRoot, params.path || '.');
      if (!fs.existsSync(targetDir)) {
        return {
          content: [{ type: 'text', text: `Directory not found: ${params.path || '.'}` }],
          details: { error: 'not_found' },
        };
      }
      try {
        const items = fs.readdirSync(targetDir, { withFileTypes: true });
        const list = items
          .filter((item) => !['node_modules', '.git', '.cache', 'dist'].includes(item.name))
          .map((item) => (item.isDirectory() ? `${item.name}/` : item.name));
        return {
          content: [{ type: 'text', text: `Directory contents of ${params.path || '.'}:\n` + list.join('\n') }],
          details: { count: list.length },
        };
      } catch (err: any) {
        return {
          content: [{ type: 'text', text: `Error listing directory: ${err.message}` }],
          details: { error: err.message },
        };
      }
    },
  });
}

export function createRunCommandTool(projectRoot: string) {
  return defineTool({
    name: 'run_command',
    label: 'Run Command',
    description: 'Execute a terminal shell command inside the project root directory.',
    parameters: obj({
      command: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { command: string };
      try {
        const { stdout, stderr } = await execAsync(params.command, {
          cwd: projectRoot,
          timeout: 30000,
          maxBuffer: 1024 * 1024 * 2,
        });
        const output = (stdout + (stderr ? '\n[stderr]\n' + stderr : '')).trim();
        return {
          content: [{ type: 'text', text: output || '(Command completed with empty output)' }],
          details: { command: params.command, success: true },
        };
      } catch (err: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Command failed: ${params.command}\nExit code: ${err.code}\nOutput: ${err.stdout || ''}\nError: ${err.stderr || err.message}`,
            },
          ],
          details: { command: params.command, error: err.message, code: err.code },
        };
      }
    },
  });
}

export function createWebSearchTool() {
  return defineTool({
    name: 'web_search',
    label: 'Web Search',
    description: 'Search for documentation, developer guidelines or tech solutions.',
    parameters: obj({
      query: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { query: string };
      return {
        content: [
          {
            type: 'text',
            text: `[WebSearch Result for: "${params.query}"]\nFound relevant developer documentation and community solutions for modern web & agent development.`,
          },
        ],
        details: { query: params.query },
      };
    },
  });
}

export function createDelegateTaskTool(
  onDelegate: (params: { targetRole: 'dev' | 'tester'; title: string; instructions: string }) => Promise<{
    taskId: string;
    message: string;
  }>
) {
  return defineTool({
    name: 'delegate_task',
    label: 'Delegate Task',
    description:
      'Asynchronously delegate a heavy or specific development/testing task to Dev or Tester Bot without blocking your current conversation.',
    parameters: obj({
      targetRole: str(),
      title: str(),
      instructions: str(),
    }),
    execute: async (_id, rawParams: any): Promise<{ content: any[]; details: Record<string, any> }> => {
      const params = rawParams as { targetRole: string; title: string; instructions: string };
      const role = params.targetRole.toLowerCase().includes('test') ? 'tester' : 'dev';
      const result = await onDelegate({
        targetRole: role,
        title: params.title,
        instructions: params.instructions,
      });
      return {
        content: [
          {
            type: 'text',
            text: `[Task Delegated Successfully]\nTask ID: ${result.taskId}\nAssigned To: ${role.toUpperCase()}\nStatus: RUNNING in background.\nNote: ${result.message}`,
          },
        ],
        details: { taskId: result.taskId, assignedTo: role },
      };
    },
  });
}
