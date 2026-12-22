import { useDiagramStore } from "../../state/diagramStore";
import { useXrayStore, type XrayTab } from "../../state/xrayStore";

/** Open X-ray (or close it when it already shows that tab). A single selected
 * shape becomes the outage right away: select, press ⇧X, see what breaks. */
export function openXray(tab: XrayTab = "impact") {
  const x = useXrayStore.getState();
  if (x.open && x.tab === tab) return x.close();
  const ds = useDiagramStore.getState();
  const solo = ds.diagramSelection.length === 1 && ds.nodes[ds.diagramSelection[0]] ? ds.diagramSelection : [];
  ds.setDiagramSelection([]);
  x.show(tab, tab === "impact" ? solo : []);
}
