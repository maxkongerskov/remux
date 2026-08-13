import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";

const execFileAsync = promisify(execFile);

export async function pickFiles() {
  const platform = os.platform();
  if (platform === "darwin") return macChoose("file");
  if (platform === "linux") return linuxChoose(false);
  if (platform === "win32") return winChoose(false);
  throw new Error("Native file picker is not available on this OS. Use Add path.");
}

export async function pickFolder() {
  const platform = os.platform();
  if (platform === "darwin") return macChoose("folder");
  if (platform === "linux") return linuxChoose(true);
  if (platform === "win32") return winChoose(true);
  throw new Error("Native folder picker is not available on this OS.");
}

export async function revealInFinder(target) {
  const platform = os.platform();
  if (platform === "darwin") {
    await execFileAsync("open", ["-R", target]);
    return;
  }
  if (platform === "linux") {
    await execFileAsync("xdg-open", [pathDir(target)]);
    return;
  }
  if (platform === "win32") {
    await execFileAsync("explorer", ["/select,", target]);
  }
}

export async function openPath(target) {
  const platform = os.platform();
  if (platform === "darwin") await execFileAsync("open", [target]);
  else if (platform === "linux") await execFileAsync("xdg-open", [target]);
  else if (platform === "win32") await execFileAsync("cmd", ["/c", "start", "", target]);
}

function pathDir(target) {
  const i = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
  return i > 0 ? target.slice(0, i) : target;
}

async function macChoose(kind) {
  const script =
    kind === "folder"
      ? `
        set f to choose folder with prompt "Choose output folder"
        return POSIX path of f
      `
      : `
        set theFiles to choose file with prompt "Choose video or audio to remux" with multiple selections allowed
        set out to ""
        repeat with f in theFiles
          set out to out & POSIX path of f & linefeed
        end repeat
        return out
      `;
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script]);
    return stdout.split(/\r?\n/).map(cleanMacPath).filter(Boolean);
  } catch (err) {
    if (cancelled(err)) return [];
    throw err;
  }
}

function cleanMacPath(p) {
  return p.replace(/\r/g, "").trim();
}

async function linuxChoose(folder) {
  const args = folder
    ? ["--file-selection", "--directory", "--title=Choose folder"]
    : ["--file-selection", "--multiple", "--separator=\n", "--title=Choose media to remux"];
  try {
    const { stdout } = await execFileAsync("zenity", args);
    return stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (err) {
    if (cancelled(err)) return [];
    throw new Error("Install zenity for the file picker, or use Add path.");
  }
}

async function winChoose(folder) {
  const script = folder
    ? `
      Add-Type -AssemblyName System.Windows.Forms
      $d = New-Object System.Windows.Forms.FolderBrowserDialog
      $d.Description = "Choose output folder"
      if ($d.ShowDialog() -eq "OK") { $d.SelectedPath }
    `
    : `
      Add-Type -AssemblyName System.Windows.Forms
      $d = New-Object System.Windows.Forms.OpenFileDialog
      $d.Multiselect = $true
      $d.Title = "Choose video or audio to remux"
      $d.Filter = "Media|*.mp4;*.mkv;*.mov;*.webm;*.avi;*.wmv;*.flv;*.ts;*.m2ts;*.mpg;*.mp3;*.m4a;*.flac;*.wav;*.aac;*.ogg;*.opus;*.aiff;*.caf;*.ac3;*.eac3;*.mka;*.ogv;*.m4v;*.3gp;*.mxf;*.wma;*.asf;*.vob|All files|*.*"
      if ($d.ShowDialog() -eq "OK") { $d.FileNames -join [Environment]::NewLine }
    `;
  try {
    const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", script]);
    return stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (err) {
    if (cancelled(err)) return [];
    throw err;
  }
}

function cancelled(err) {
  const msg = String(err?.stderr || err?.message || err);
  return (
    err?.code === 1 ||
    /User canceled|cancelled|canceled|-128/i.test(msg)
  );
}
