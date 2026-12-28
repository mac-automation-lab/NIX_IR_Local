cask "nix-ir" do
  version "3.26.5"
  sha256 "b43b79013771694fc3be202d740698e47d4207920526628e3ab623abea45d040"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/e721dfdeffdd3ca4140d72f52d8039e6ad610f87"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-e721dfdeffdd3ca4140d72f52d8039e6ad610f87/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-e721dfdeffdd3ca4140d72f52d8039e6ad610f87/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
