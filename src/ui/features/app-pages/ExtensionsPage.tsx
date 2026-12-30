import "./app-pages.css";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { PluginPages } from "./plugin-access/PluginPages";
import { clearPluginAccessReview, getPluginAccessState } from "./plugin-access/pluginAccessStore";

export function ExtensionsPage() {
  const navigation = useNavigation();

  // Back on a review a link opened returns to the view that asked for it.
  const onReviewBack = (fromRequest: boolean) => {
    const request = getPluginAccessState().review;
    clearPluginAccessReview();
    if (fromRequest && request?.returnOnBack && navigation.canGoBack) navigation.back();
  };

  return <PluginPages onReviewBack={onReviewBack} />;
}
