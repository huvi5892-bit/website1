// Runtime foundation for the donation integration. Static asset routing stays
// unchanged; no webhook or transaction collection is enabled by this release.
export default {
  fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
