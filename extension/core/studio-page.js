export function studioPageOptions(opts, settings, session) {
  if (session?.imported) return opts;
  return { ...opts, studioPage: true, amounts: settings?.studioAmounts !== false };
}

export function studioVideoSettings(settings, session, privateView) {
  if (session?.imported) return undefined;
  const privateSites = [...new Set([...(settings.privateSites || []), ...(session?.settings?.privateSites || [])])];
  return { privateSites, privateSuggested: !!privateView && settings.privateSuggested !== false };
}
