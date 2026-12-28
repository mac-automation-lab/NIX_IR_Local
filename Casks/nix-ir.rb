cask "nix-ir" do
  version "3.26.1"
  sha256 "eb663108f7f954b041ca9935a53bce86d447275137184e8cd1e85e41c1cc5cbc"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/d1a970ef8f252d95283cf73206d569797d392a9c"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-d1a970ef8f252d95283cf73206d569797d392a9c/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-d1a970ef8f252d95283cf73206d569797d392a9c/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
