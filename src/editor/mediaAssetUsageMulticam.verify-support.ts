import assert from 'node:assert/strict';
import { projectReduce } from './reduce';
import { runProjectMigrations } from '../persist/migrations';
import { restrictedSources } from '../persist/portableProject';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from './types';

type ClipFactory = (id: string, name: string, src: string, sourceAssetId?: string) => TimelineItem;

export const verifyMulticamAssetRemoval = ({
  doc,
  assetA,
  assetB,
  otherAsset,
  clip,
}: {
  doc: ProjectDoc;
  assetA: MediaAsset;
  assetB: MediaAsset;
  otherAsset: MediaAsset;
  clip: ClipFactory;
}): void => {
  const targetAngleA = {
    ...clip('multicam-a', assetA.name, assetA.src, assetA.id),
    durationInFrames: 45,
    multicamGroupId: 'multicam-target',
    multicamAngleId: 'target-angle-a',
  };
  const targetAngleB = {
    ...clip('multicam-b', assetB.name, assetB.src, assetB.id),
    durationInFrames: 45,
    multicamGroupId: 'multicam-target',
    multicamAngleId: 'target-angle-b',
  };
  const targetAngleBSplit = {
    ...targetAngleB,
    id: 'multicam-b-split',
    startFrame: 45,
  };
  const independentAngleB = {
    ...clip('independent-b', assetB.name, assetB.src, assetB.id),
    multicamGroupId: 'multicam-independent',
    multicamAngleId: 'independent-angle-b',
  };
  const independentAngleC = {
    ...clip('independent-c', otherAsset.name, otherAsset.src, otherAsset.id),
    multicamGroupId: 'multicam-independent',
    multicamAngleId: 'independent-angle-c',
  };
  const multicamTimeline: Timeline = {
    ...doc.timelines[0]!,
    id: 'multicam-timeline',
    items: [targetAngleA, targetAngleB, targetAngleBSplit, independentAngleB, independentAngleC],
    multicamGroups: [
      {
        id: 'multicam-target',
        referenceAngleId: 'target-angle-a',
        masterAngleId: 'target-angle-a',
        angles: [
          {
            id: 'target-angle-a',
            itemId: targetAngleA.id,
            source: targetAngleA,
            label: 'Camera A',
            offsetFrames: 0,
            confidence: 1,
          },
          {
            id: 'target-angle-b',
            itemId: targetAngleB.id,
            source: targetAngleB,
            label: 'Camera B',
            offsetFrames: 0,
            confidence: 1,
          },
        ],
        syncMethod: 'audio' as const,
        evidence: [],
      },
      {
        id: 'multicam-independent',
        referenceAngleId: 'independent-angle-b',
        masterAngleId: 'independent-angle-b',
        angles: [
          {
            id: 'independent-angle-b',
            itemId: independentAngleB.id,
            source: independentAngleB,
            label: 'Independent B',
            offsetFrames: 0,
            confidence: 1,
          },
          {
            id: 'independent-angle-c',
            itemId: independentAngleC.id,
            source: independentAngleC,
            label: 'Independent C',
            offsetFrames: 0,
            confidence: 1,
          },
        ],
        syncMethod: 'audio' as const,
        evidence: [],
      },
    ],
  };
  const removedMulticam = projectReduce(
    {
      ...doc,
      activeTimelineId: multicamTimeline.id,
      timelines: [multicamTimeline],
    },
    { type: 'pool.removeAsset', id: assetA.id },
  ).timelines[0]!;

  const clock = { frameCount: 42, frameRate: { numerator: 30, denominator: 1 }, dropFrame: false };
  const selection = {
    id: 'restricted', source: 'shared-angle', name: 'Angle A', tags: '', purpose: '',
    origin: 'local', author: 'Author', license: 'Local use', checked: '2025-01-01',
    allowed: true, portable: false, inSec: 0, outSec: 10, head: 0, tail: 0,
  };
  const removedMaster = {
    ...assetA,
    originalFilePath: 'D:/Master/Angle A.mov',
    sourceFilename: 'Angle A.mov',
    sourceContentHash: 'a'.repeat(64),
    sourceRevision: 'source-sha256-' + 'a'.repeat(64),
    sourceTimecode: clock,
    captureClock: clock,
    sourceSize: 123,
    sourceModifiedAt: 456,
    sharedSource: { id: selection.source, stamp: 'stamp', selection },
  };
  const ambiguousAngle = { ...targetAngleA, id: 'ambiguous-angle', name: 'Edited angle', sourceAssetId: undefined };
  const timelineWithAmbiguous = {
    ...multicamTimeline,
    items: multicamTimeline.items.map(item => item.id === targetAngleA.id
      ? { ...item, sourceFilename: 'Existing snapshot filename.mov' }
      : item),
    multicamGroups: multicamTimeline.multicamGroups!.map(group => group.id === 'multicam-target'
      ? { ...group, angles: [...group.angles,
          { ...group.angles[0]!, id: 'angle-ambiguous', itemId: ambiguousAngle.id, source: ambiguousAngle },
          { ...group.angles[0]!, id: 'angle-other', itemId: independentAngleC.id, source: independentAngleC },
        ] }
      : group),
  };
  const poolDoc = { ...doc, activeTimelineId: timelineWithAmbiguous.id, timelines: [timelineWithAmbiguous], assets: [removedMaster, assetB, otherAsset] };
  const angleOnlyDoc = {
    ...poolDoc,
    assets: [{ ...removedMaster, sharedSource: undefined }, assetB, otherAsset],
    timelines: [{ ...timelineWithAmbiguous, multicamGroups: timelineWithAmbiguous.multicamGroups.map(group => ({
      ...group, angles: group.angles.map(angle => angle.source.sourceAssetId === removedMaster.id
        ? { ...angle, source: { ...angle.source, sharedSelect: selection } } : angle),
    })) }],
  };
  assert.equal(projectReduce(angleOnlyDoc, { type: 'pool.relinkAsset', id: removedMaster.id, src: removedMaster.src }), angleOnlyDoc);
  const retainedDoc = projectReduce(poolDoc, { type: 'pool.removeAsset', id: removedMaster.id, poolOnly: true });
  const renamed = projectReduce(poolDoc, { type: 'pool.updateAsset', id: removedMaster.id, patch: { name: ambiguousAngle.name } });
  const renamedAngles = renamed.timelines[0]!.multicamGroups![0]!.angles;
  assert.equal(renamedAngles[0]!.source.name, ambiguousAngle.name);
  assert.equal(renamedAngles.find(angle => angle.id === 'angle-ambiguous')!.source.sourceAssetDetached, true);
  const reopened = runProjectMigrations(JSON.parse(JSON.stringify(retainedDoc)))!.doc;
  const retainedTimeline = reopened.timelines[0]!;
  const retainedClip = retainedTimeline.items[0]!;
  const retainedAngleSource = retainedTimeline.multicamGroups![0]!.angles[0]!.source;
  assert.deepEqual(retainedAngleSource.sharedSelect, selection);
  const angleOnly = { ...reopened, timelines: [{ ...retainedTimeline, items: [] }] };
  assert.equal(restrictedSources(angleOnly).has(removedMaster.src), true, 'portable export reads a restriction held only by an angle snapshot');
  assert.equal(restrictedSources(angleOnly).has(otherAsset.src), false);
  assert.equal(retainedClip.sourceFilename, 'Existing snapshot filename.mov');
  assert.equal(retainedAngleSource.sourceFilename, removedMaster.sourceFilename);
  for (const source of [retainedClip, retainedAngleSource]) {
    for (const field of ['originalFilePath', 'sourceContentHash', 'sourceRevision', 'sourceTimecode', 'captureClock', 'sourceSize', 'sourceModifiedAt'] as const) {
      assert.deepEqual(source[field], removedMaster[field]);
    }
  }
  const afterOrdinaryRemoval = projectReduce(poolDoc, { type: 'pool.removeAsset', id: removedMaster.id });
  const afterSiblingRemoval = projectReduce(afterOrdinaryRemoval, { type: 'pool.removeAsset', id: assetB.id });
  assert.ok(afterOrdinaryRemoval.timelines[0]!.multicamGroups![0]!.angles.some(angle => angle.id === 'angle-ambiguous' && angle.source.sourceAssetDetached));
  assert.ok(afterSiblingRemoval.timelines[0]!.multicamGroups?.some(group => group.angles.some(angle => angle.id === 'angle-ambiguous')));
  assert.equal(
    removedMulticam.items.some((item) => item.id === targetAngleA.id),
    false,
    'the deleted asset angle must be removed from the timeline',
  );
  assert.deepEqual(
    removedMulticam.multicamGroups?.map((group) => group.id),
    ['multicam-independent'],
    'deleting one angle from a two-angle group must collapse only that group',
  );
  for (const id of [targetAngleB.id, targetAngleBSplit.id]) {
    const survivor = removedMulticam.items.find((item) => item.id === id);
    assert.equal(survivor?.multicamGroupId, undefined, 'collapsed group membership must be removed from survivors');
    assert.equal(survivor?.multicamAngleId, undefined, 'collapsed angle membership must be removed from split descendants');
  }
  assert.equal(
    removedMulticam.items.find((item) => item.id === independentAngleB.id)?.multicamGroupId,
    'multicam-independent',
    'unrelated multicam membership must be preserved',
  );
  const survivingMulticamGroupIds = new Set(removedMulticam.multicamGroups?.map((group) => group.id) ?? []);
  for (const item of removedMulticam.items) {
    assert.ok(
      !item.multicamGroupId || survivingMulticamGroupIds.has(item.multicamGroupId),
      `timeline item ${item.id} must not reference a missing multicam group`,
    );
  }
};
