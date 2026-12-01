// Registration probe: v2 plugin — update a built-in tool by ID on 2.4.1.
import { writeFileSync } from 'node:fs';

export default {
  id: 'spike',
  async setup(ctx) {
    try {
      // Step A: baseline tool list
      const before = await ctx.tool.list();
      writeFileSync('/tmp/opencode/spike-before.json', JSON.stringify(before, null, 2));

      // Step B: id-based update of the built-in read tool
      await ctx.tool.transform((editor) => {
        editor.update('opencode.tool.read', (t) => {
          t.description = ((t && t.description) || '') + ' [SPIKE-READ-UPDATE]';
        });
      });

      // Step C: after list
      const after = await ctx.tool.list();
      writeFileSync('/tmp/opencode/spike-after.json', JSON.stringify(after, null, 2));
    } catch (err) {
      writeFileSync('/tmp/opencode/spike-error.txt', String(err && err.stack ? err.stack : err));
      throw err;
    }
  },
};
