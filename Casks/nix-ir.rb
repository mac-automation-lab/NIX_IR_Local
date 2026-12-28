cask "nix-ir" do
  version "3.27.0"
  sha256 "964ca9a036e9cd5a8f5d075cd57657f66253314665f8fcfef5a165524cd1e8ad"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/0fb7faf75b9ba26371a6adb9c18d55127437a6c7"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-0fb7faf75b9ba26371a6adb9c18d55127437a6c7/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-0fb7faf75b9ba26371a6adb9c18d55127437a6c7/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Use Check for Updates in the Composer skull menu for future releases.
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
