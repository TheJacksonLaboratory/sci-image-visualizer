import type { IImageInfo } from '../../contracts/image.contract';
import { sliceFileReader } from './slice-files';

describe('sliceFileReader', () => {
  const info = (over: Partial<IImageInfo>): IImageInfo =>
    ({ fileName: 'f', urls: ['/0', '/1'], isStack: true, tiled: false, ...over }) as IImageInfo;
  const fetchBlob = jest.fn();

  it('reads a stack whose slices are files of their own', () => {
    expect(sliceFileReader(info({}), fetchBlob)).toEqual(expect.any(Function));
  });

  it('has none for a single image, a served stack or no image', () => {
    expect(sliceFileReader(info({ isStack: false }), fetchBlob)).toBeNull();
    expect(sliceFileReader(info({ tiled: undefined }), fetchBlob)).toBeNull();
    expect(sliceFileReader(info({ urls: ['/0'] }), fetchBlob)).toBeNull();
    expect(sliceFileReader(null, fetchBlob)).toBeNull();
  });

  it('a slice without a file is an error naming it', async () => {
    const read = sliceFileReader(info({}), fetchBlob)!;
    await expect(read(4, { x: 0, y: 0, width: 1, height: 1 }, 1, 1)).rejects.toThrow('Slice 5');
    expect(fetchBlob).not.toHaveBeenCalled();
  });
});
