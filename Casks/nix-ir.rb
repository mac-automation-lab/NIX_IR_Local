cask "nix-ir" do
  version "3.25.3"
  sha256 "c363ce24d686785220e490d34bd5715e3e9bf6fb4417ebbcf21fd7b0ac65153f"

  url "https://codeload.github.com/mac-automation-lab/NIX_IR_Local/tar.gz/03c54e5ecb4a71406992c14ab02ebebd216f1466"
  name "NIX-IR Local"
  desc "Install and verify the Codex plugin and macOS Composer after user approval"
  homepage "https://github.com/mac-automation-lab/NIX_IR_Local"

  depends_on macos: :ventura
  depends_on formula: "pnpm@10"

  installer script: {
    executable:   "/bin/bash",
    args:         ["#{staged_path}/NIX_IR_Local-03c54e5ecb4a71406992c14ab02ebebd216f1466/scripts/nix-ir-setup", "setup"],
    sudo:         false,
    must_succeed: true,
  }

  binary "NIX_IR_Local-03c54e5ecb4a71406992c14ab02ebebd216f1466/scripts/nix-ir-setup", target: "nix-ir-setup"

  caveats <<~EOS
    Review only the three NIX-IR Local hooks in Codex and Composer accessibility in macOS.
    Verification runs automatically. Check again with nix-ir-setup verify.
    Removing this setup tool keeps your plugin, app, settings and history.
  EOS
end
