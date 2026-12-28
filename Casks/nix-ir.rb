cask "nix-ir" do
  version "3.26.4"
  sha256 "291c7412f1941f2f553e557775f57add9cd6822870b7456aac397941950adb03"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/f60b822c0bcc359aa772c24928144b1794db27bf"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-f60b822c0bcc359aa772c24928144b1794db27bf/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-f60b822c0bcc359aa772c24928144b1794db27bf/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
