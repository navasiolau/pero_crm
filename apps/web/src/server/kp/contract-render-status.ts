const stages = {
  PREPARE: "подготовка договора",
  APPENDIX: "отрисовка приложений",
  DOCX: "сборка файла Word",
  STORAGE: "передача файла в хранилище",
} as const;

export type ContractRenderStage = keyof typeof stages;

export function contractRenderError(stage: ContractRenderStage, stalled: boolean) {
  return {
    code: `CONTRACT_${stalled ? "STALLED" : "FAILED"}_${stage}`,
    message: stalled ? `Остановлен выпуск договора. Нет прогресса на этапе «${stages[stage]}»`
      : `Не удалось выпустить договор. Этап «${stages[stage]}»`,
  };
}

export function contractJobErrorMessage(code: string | null) {
  for (const stage of Object.keys(stages) as ContractRenderStage[]) {
    for (const stalled of [true, false]) {
      const error = contractRenderError(stage, stalled);
      if (code === error.code) return error.message;
    }
  }
  if (code === "CONTRACT_CLIENT_OR_DRAFT_CHANGED" || code === "CONTRACT_SOURCE_CHANGED" ||
    code === "CONTRACT_REVISION_CHANGED" || code === "CONTRACT_CLIENT_BINDING_CHANGED" || code === "CONTRACT_TEMPLATE_CHANGED")
    return "Снимок договора устарел. Откройте актуальную форму и запустите выпуск заново";
  if (code === "KP_ARTIFACT_IO_FAILED" || code === "KP_ARTIFACT_UNAVAILABLE" || code === "KP_ARTIFACT_CHECKSUM")
    return contractRenderError("STORAGE", false).message;
  return null;
}
