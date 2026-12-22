// Settings on disk, in-memory lists and execution receipts are different
// signals. The shared daemon never stands in for a desktop stdio process.
export function plan(args) {
  if (args.length > 1 || (args.length && !["--after-install", "--check", "--reload-daemon"].includes(args[0])))
    throw Error("Expected --check, --after-install or --reload-daemon");
  return {
    install: args[0] === "--after-install",
    enable: args.length === 0 || args[0] === "--reload-daemon",
    apply: args[0] !== "--check",
  };
}

export function coverage({ lastTurn, enabled, thread, daemon, workerChangedAt }) {
  const owner = !thread ? "no-thread" :
    daemon.currentThreadLoaded ? "shared-daemon" : "not-on-shared-daemon";
  const loaded = owner === "shared-daemon" ? daemon.currentThreadCovered : null;
  // Receipts are keyed to the turn and survive a mid-turn plugin update.
  // ctime can also change with permissions. Only flag older evidence, never
  // infer the version that ran from the presence of a receipt.
  const submissionBeforeWorkerChange = thread && lastTurn?.state === "observed" &&
    Number.isSafeInteger(lastTurn.submittedAt) && Number.isSafeInteger(workerChangedAt)
    ? lastTurn.submittedAt < workerChangedAt : null;
  const state = !enabled ? "disabled" : !thread ? "no-thread" :
    lastTurn?.state !== "observed" ? "submission-unconfirmed" :
    lastTurn.automaticFolds > 0 ? "fold-observed" :
    lastTurn.firstBashAt ? "post-observed" : "submission-observed";
  const reason = lastTurn?.denialReason === "raw_requested" ? "원문 출력 요청" :
    lastTurn?.denialReason === "sensitive_detected" ? "민감정보" : "원문 요청 또는 민감정보";
  const advice = state === "disabled" ? "프로젝트 선택과 최적화 설정을 확인하세요." :
    loaded === false ? "공유 데몬의 갱신 결과를 확인하세요." :
    thread && lastTurn?.state === "observed" && lastTurn.eligible === false
      ? "제출 훅은 실행됐습니다. " + reason + " 판정으로 이 턴의 로그와 파일 재조회 결과는 축약하지 않습니다. 다음 요청에서 다시 판정합니다." :
    submissionBeforeWorkerChange
      ? "이번 턴의 제출 기록은 설치 파일 변경 전입니다. 다음 요청의 기록을 확인하거나 같은 턴에서 지원하는 소스를 다시 읽고 lastTurn.automaticFolds가 증가하는지 확인하세요." :
    state === "submission-unconfirmed" && loaded === null
      ? "이 창을 소유한 앱에서 설정 → Hooks → NIX-IR Local의 UserPromptSubmit을 껐다 켠 뒤 같은 대화에서 NIX-IR 통계로 확인하세요."
      : state === "submission-unconfirmed" || state === "no-thread"
        ? "같은 대화에서 NIX-IR 통계로 제출 훅을 확인하세요." : null;
  return { owner, loaded, state, submissionBeforeWorkerChange, advice };
}
