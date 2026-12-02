{ pkgs, ... }: {
  packages = [
    pkgs.nodejs_24
    pkgs.git
    pkgs.gh
  ];

  scripts.exec.exec = "node src/main.js";
}
