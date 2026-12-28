cask "nix-ir" do
  version "3.26.2"
  sha256 "520da4e1f5d39a56b3b918187a37f2a297f4475a60d900dbee4f7eb8dd11d8a7"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/8368f13f92ac206bbb43c35013a91cd9233c674c"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-8368f13f92ac206bbb43c35013a91cd9233c674c/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-8368f13f92ac206bbb43c35013a91cd9233c674c/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
