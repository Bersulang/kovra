import { Component, createRef, type HTMLAttributes } from "react";
import { placesOf, playList, still, type Places } from "../lib/motion";

/**
 * A box whose children (`data-flip="<id>"`, not nested) keep their identity while the list changes. `sig` says what the list looks like now;
 * nothing is measured unless it changes. (A class: only getSnapshotBeforeUpdate sees the places right before React changes them.)
 */
export class Flip extends Component<{ sig: string } & HTMLAttributes<HTMLDivElement>> {
  private box = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(prev: Readonly<{ sig: string }>): Places | null {
    return prev.sig === this.props.sig || still() || !this.box.current ? null : placesOf(this.box.current);
  }

  componentDidUpdate(_p: unknown, _s: unknown, before: Places | null) {
    if (before && this.box.current) playList(this.box.current, before);
  }

  render() {
    const { sig: _sig, ...rest } = this.props;
    return <div {...rest} ref={this.box} />;
  }
}
