const { $, chalk } = globalThis;

function timestamp() {
  return new Date().toLocaleTimeString("ja-JP", { hour12: false });
}

export function log(msg) {
  console.log(`${chalk.gray(`[${timestamp()}]`)} ${chalk.cyan("harness")} ${msg}`);
}

export function warn(msg) {
  console.warn(`${chalk.gray(`[${timestamp()}]`)} ${chalk.yellow("harness")} ${msg}`);
}

export function errLog(msg) {
  console.error(`${chalk.gray(`[${timestamp()}]`)} ${chalk.red("harness")} ${msg}`);
}

export async function notifyDesktop(title, body) {
  if (process.platform !== "darwin") return;
  const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
  await $`osascript -e ${script}`.nothrow().quiet();
}
