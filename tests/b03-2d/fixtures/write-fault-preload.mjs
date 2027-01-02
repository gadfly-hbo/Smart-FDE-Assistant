// 08D 写出归属测试专用故障注入（只在测试用 node --import 加载，注入目标为自建临时副本中的 --out）。
// 通过 FAULT_MODE 指定：short-write / write-swap / dir-intruder / rename-fail / rename-swap，
// 以及提交前暂存身份专项（钩子本身不抛错，由 CLI 提交前核暂存真实身份裁决）：first-write-swap / close-swap / close-remove / close-symlink-self / close-hardlink-input。
// 每个子进程只注入一次；恢复重试不加载本文件。钩子内一律用绑定的原始 open/write/close 写文件，避免 Node 内部 writeFileSync 重入钩子。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

const origOpenSync = fs.openSync.bind(fs);
const origWriteSync = fs.writeSync.bind(fs);
const origCloseSync = fs.closeSync.bind(fs);
const origRenameSync = fs.renameSync.bind(fs);
const origSymlinkSync = fs.symlinkSync.bind(fs);
const origLinkSync = fs.linkSync.bind(fs);

const mode = process.env.FAULT_MODE ?? "";
const outTarget = process.env.FAULT_OUT ? resolve(process.env.FAULT_OUT) : null;
const inputTarget = process.env.FAULT_INPUT ? resolve(process.env.FAULT_INPUT) : null;
const statePath = process.env.FAULT_STATE || null;
let tmpPath = null;
let tmpFd = null;
let injected = false;

function writeRawFile(path, text, flag = "wx") {
  const fd = origOpenSync(path, flag);
  try {
    const b = Buffer.from(text, "utf8");
    let off = 0;
    while (off < b.length) {
      const n = origWriteSync(fd, b, off, b.length - off, null);
      if (n <= 0) throw new Error("writeRawFile 0 bytes");
      off += n;
    }
  } finally {
    origCloseSync(fd);
  }
}

function saveState(extra) {
  if (!statePath) return;
  writeRawFile(statePath, JSON.stringify({ mode, tmpPath, ...extra }), "w");
}

fs.openSync = (path, flags, ...rest) => {
  const fd = origOpenSync(path, flags, ...rest);
  if (!injected && typeof path === "string" && flags === "wx" && basename(path).includes(".tmp-")) {
    tmpPath = path;
    tmpFd = fd;
    saveState({ event: "open" });
  }
  return fd;
};

fs.writeSync = (fd, buffer, offset, length, position) => {
  if (!injected && tmpFd !== null && fd === tmpFd && tmpPath !== null && outTarget !== null) {
    if (mode === "short-write" || mode === "write-swap" || mode === "dir-intruder") {
      injected = true;
      origWriteSync(fd, buffer, offset, Math.min(23, length), position);
      if (mode === "write-swap") {
        origRenameSync(tmpPath, join(dirname(tmpPath), "moved-during-write.tmp"));
        writeRawFile(tmpPath, "OTHER-OWNER-DURING-WRITE", "wx");
        const st = fs.lstatSync(tmpPath);
        saveState({ event: mode, replacementIno: st.ino });
      } else if (mode === "dir-intruder") {
        writeRawFile(join(dirname(tmpPath), "intruder-keep.txt"), "KEEP-INTRUDER\n", "wx");
        saveState({ event: mode });
      } else {
        saveState({ event: mode });
      }
      throw Object.assign(new Error(`injected ${mode} ENOSPC`), { code: "ENOSPC" });
    }
  }
  if (!injected && mode === "first-write-swap" && tmpFd !== null && fd === tmpFd && tmpPath !== null) {
    // 首写仅落 137 字节后把原暂存改名搬走，在同路径放入他方 SECOND_WRITER；原 fd 后续写全到已搬走 inode，close 正常返回。
    injected = true;
    const n = origWriteSync(fd, buffer, offset, Math.min(137, length), position);
    origRenameSync(tmpPath, join(dirname(tmpPath), "moved-first-write.tmp"));
    writeRawFile(tmpPath, "SECOND_WRITER", "wx");
    const st = fs.lstatSync(tmpPath);
    saveState({ event: mode, replacementIno: st.ino });
    return n;
  }
  return origWriteSync(fd, buffer, offset, length, position);
};

fs.closeSync = (fd) => {
  const r = origCloseSync(fd);
  if (!injected && tmpFd !== null && fd === tmpFd && tmpPath !== null) {
    if (mode === "close-swap" || mode === "close-remove" || mode === "close-symlink-self" || (mode === "close-hardlink-input" && inputTarget !== null)) {
      // close 完成后、提交前发生替换/缺失/别名；钩子不抛错，若 CLI 未核暂存身份就会直接 rename 假成功。
      injected = true;
      if (mode === "close-swap") {
        origRenameSync(tmpPath, join(dirname(tmpPath), "moved-at-close.tmp"));
        writeRawFile(tmpPath, "OTHER-OWNER-AFTER-CLOSE", "wx");
      } else if (mode === "close-remove") {
        origRenameSync(tmpPath, join(process.cwd(), "moved-away-no-replacement.tmp"));
      } else if (mode === "close-symlink-self") {
        // 指向本次原暂存 inode 的符号链接别名：stat 会误认 inode 一致，lstat 必须识别为链接而拒绝。
        origRenameSync(tmpPath, join(dirname(tmpPath), "moved-own-inode.tmp"));
        origSymlinkSync("moved-own-inode.tmp", tmpPath);
      } else if (mode === "close-hardlink-input") {
        // tmp 换为指向 --input 的硬链接（普通文件但 inode 不同），同时搬走原暂存。
        origRenameSync(tmpPath, join(dirname(tmpPath), "moved-own-before-link.tmp"));
        origLinkSync(inputTarget, tmpPath);
      }
      saveState({ event: mode });
    }
  }
  return r;
};

fs.renameSync = (src, dst) => {
  if (!injected && outTarget !== null && typeof src === "string" && resolve(dst) === outTarget && basename(src).includes(".tmp-")) {
    if (mode === "rename-fail") {
      injected = true;
      saveState({ event: mode });
      throw Object.assign(new Error("injected rename EIO"), { code: "EIO" });
    }
    if (mode === "rename-swap") {
      injected = true;
      origRenameSync(src, join(dirname(src), "moved-during-rename.tmp"));
      writeRawFile(src, "OTHER-OWNER-AT-RENAME", "wx");
      const st = fs.lstatSync(src);
      saveState({ event: mode, replacementIno: st.ino });
      throw Object.assign(new Error("injected rename EIO after swap"), { code: "EIO" });
    }
  }
  return origRenameSync(src, dst);
};

syncBuiltinESMExports();
