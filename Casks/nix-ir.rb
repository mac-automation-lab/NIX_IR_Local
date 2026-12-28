cask "nix-ir" do
  version "3.28.0"
  sha256 "207554e03226ec42f6941f215cbe2e51bc21945f431e694c698fd80a70924fe0"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/e72b1c0b4a817b5b56e19f8a6b2f1db1bffaab9e"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-e72b1c0b4a817b5b56e19f8a6b2f1db1bffaab9e/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-e72b1c0b4a817b5b56e19f8a6b2f1db1bffaab9e/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
