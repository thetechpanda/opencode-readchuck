// Registration control: v2 plugin — editor.add by bare name 'read'.
import { writeFileSync } from 'node:fs';

export default {
  id: 'spike-add',
  async setup(ctx) {
    try {
      try {
        await ctx.tool.transform((editor) => {
          editor.add({
            name: 'read',
            description: 'SPIKE ADD BY NAME',
            input: { 'x': {} },
            execute: async () => 'spike-add',
          });
        });
      } catch (addErr) {
        // Capture, then retry with a minimal Info shape.
        writeFileSync('/tmp/opencode/spike-error-add.txt',
          'first add threw: ' + String(addErr && addErr.stack ? addErr.stack : addErr) + '\n');
        await ctx.tool.transform((editor) => {
          editor.add({ name: 'read', description: 'SPIKE ADD BY NAME (minimal)' });
        });
      }
      const after = await ctx.tool.list();
      writeFileSync('/tmp/opencode/spike-add.json', JSON.stringify(after, null, 2));
    } catch (err) {
      writeFileSync('/tmp/opencode/spike-error-add.txt',
        'setup threw: ' + String(err && err.stack ? err.stack : err) + '\n');
      throw err;
    }
  },
};
