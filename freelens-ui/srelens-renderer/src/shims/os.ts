// Browser shim for node:os (Freelens' user-info injectable calls userInfo()).

export const EOL = "\n";

export function userInfo() {
  return { uid: 1000, gid: 1000, username: "user", homedir: "/home/user", shell: "/bin/bash" };
}

export function homedir(): string {
  return "/home/user";
}

export function hostname(): string {
  return "localhost";
}

export function platform(): string {
  return "linux";
}

export function type(): string {
  return "Linux";
}

export function release(): string {
  return "6.0.0";
}

export function arch(): string {
  return "x64";
}

export function cpus() {
  return [{ model: "cpu", speed: 2400 }];
}

export function tmpdir(): string {
  return "/tmp";
}

const os = { EOL, userInfo, homedir, hostname, platform, type, release, arch, cpus, tmpdir };
export default os;
