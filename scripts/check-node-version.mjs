const [major, minor, patch] = process.versions.node.split('.').map(Number);
const supported = major === 22 && (minor > 23 || (minor === 23 && patch >= 2));

if (!supported) {
  console.error(`AI4Figure 需要 Node 22.23.2–22.x，当前为 ${process.version}。请使用项目中的 .node-version 或 .nvmrc。`);
  process.exit(1);
}
