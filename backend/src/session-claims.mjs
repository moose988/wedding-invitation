export function sessionFromPayload(payload) {
  return {
    session: {
      sid: typeof payload.admin2faSid === 'string' ? payload.admin2faSid : null,
      until: Number.isInteger(payload.admin2faUntil) ? payload.admin2faUntil : null,
    },
    demoCleanup: payload.demoCleanup === true,
  };
}
