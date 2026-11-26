import {ReferencedValue, ReferencedValueItemsAsObject} from './ReferencedValue';

interface IReferenceManager {
    /**
     * Resolves each requested reference to its current value. If a
     * requested reference cannot be resolved (unknown device/parameter),
     * omit it from the returned array rather than throwing - Program will
     * reject the run with an UnresolvedReferenceError listing every target
     * that came back missing.
     */
    load(references: ReferencedValueItemsAsObject[]): Promise<ReferencedValue[]>;
    /**
     * Receives the parameters the run changed (Write statements), called only
     * after sendCommands() succeeded. `dry` is the flag run() was called with,
     * the same one sendCommands() gets: when it is true, the host should not
     * persist the values (a dry run is a simulation).
     */
    store(references: ReferencedValue[], dry: boolean): Promise<void>;
}

export {IReferenceManager};
