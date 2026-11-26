export const useNavigation = () => ({
  to: () => { throw new Error("Unexpected navigation from the split-layout fixture"); },
});
