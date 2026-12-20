import { sidebarItemInjectionToken } from "@freelensapp/cluster-sidebar";
import { Icon } from "@freelensapp/icon";
import { getInjectable } from "@ogre-tools/injectable";
import { computed } from "mobx";
import { frontEndRouteInjectionToken } from "@freelens-core/common/front-end-routing/front-end-route-injection-token";
import { navigateToRouteInjectionToken } from "@freelens-core/common/front-end-routing/navigate-to-route-injection-token";
import routeIsActiveInjectable from "@freelens-core/renderer/routes/route-is-active.injectable";
import { routeSpecificComponentInjectionToken } from "@freelens-core/renderer/routes/route-specific-component-injection-token";
import { SecurityPage } from "./security-view";

import type { DiContainer } from "@ogre-tools/injectable";

export const securityRouteInjectable = getInjectable({
  id: "security-route",

  instantiate: () => ({
    path: "/security",
    clusterFrame: true,
    isEnabled: computed(() => true),
  }),

  injectionToken: frontEndRouteInjectionToken,
});

const securityRouteComponentInjectable = getInjectable({
  id: "security-route-component",

  instantiate: (di) => ({
    route: di.inject(securityRouteInjectable),
    Component: SecurityPage,
  }),

  injectionToken: routeSpecificComponentInjectionToken,
});

const securitySidebarItemInjectable = getInjectable({
  id: "sidebar-item-security",

  instantiate: (di) => {
    const route = di.inject(securityRouteInjectable);
    const navigateToRoute = di.inject(navigateToRouteInjectionToken);

    return {
      parentId: null,
      title: "Security",
      getIcon: () => <Icon material="security" />,
      onClick: () => navigateToRoute(route),
      isActive: di.inject(routeIsActiveInjectable, route),
      isVisible: route.isEnabled,
      orderNumber: 105,
    };
  },

  injectionToken: sidebarItemInjectionToken,
});

export function registerSecurityInjectables(di: DiContainer): void {
  for (const injectable of [
    securityRouteInjectable,
    securityRouteComponentInjectable,
    securitySidebarItemInjectable,
  ]) {
    try {
      di.register(injectable as never);
    } catch {
      // Already registered in this container.
    }
  }
}
