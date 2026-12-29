import net from "node:net";

if ("bun" in process.versions) {
  throw new Error("test:node has to run on Node, not on Bun");
}

// Mocks don't work the same here as on Bun. If one doesn't take, the test must
// fail rather than call the provider it stands in for.
const LOCAL_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const connectAnywhere = net.Socket.prototype.connect;

interface Target {
  host?: string;
  path?: string;
}

const targetOf = ([first, second]: unknown[]): Target => {
  // Node passes its own calls on as one `[options, callback]`.
  if (Array.isArray(first)) {
    return targetOf(first);
  }

  return typeof first === "object" && first !== null
    ? first
    : { host: typeof second === "string" ? second : undefined };
};

net.Socket.prototype.connect = function connect(
  this: net.Socket,
  ...args: unknown[]
) {
  const { host = "localhost", path } = targetOf(args);

  if (path || LOCAL_HOSTS.has(host)) {
    return connectAnywhere.apply(
      this,
      args as Parameters<typeof connectAnywhere>
    );
  }

  process.nextTick(() => {
    this.destroy(new Error(`a test tried to connect to ${host}`));
  });

  return this;
};
