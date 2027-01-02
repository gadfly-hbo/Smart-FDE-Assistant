// 测试夹具：通过 --import 注入“第二个暂存文件重命名失败”，核多目标写出在提交阶段故障时的回滚。
// 只在测试进程中生效，不进入分发包。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const saved = fs.renameSync;
let count = 0;
fs.renameSync = (src, dst) => {
  if (String(src).includes(".sfde-tmp-") && (count += 1) === 2) throw new Error("injected stage 2");
  return saved(src, dst);
};
syncBuiltinESMExports();
