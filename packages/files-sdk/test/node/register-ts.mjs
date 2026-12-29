// For a process a test starts: Node strips the types from a `.ts` file, but
// doesn't look for one where the source says `.js`.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        return next(specifier.replace(/\.js$/u, ".ts"), context);
      }

      throw error;
    }
  },
});
