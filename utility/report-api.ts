import { File, UploadType } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';

export interface ContactInfo {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

export interface ReportData {
  description: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_number: string;
}

// "lat, lon" from the picker's EXIF, or '' if the photo has no GPS data. iOS gives an
// unsigned GPSLatitude plus GPSLatitudeRef (N/S); Android gives a signed GPSLatitude.
export const getPhotoLocation = (exif?: Record<string, any> | null): string => {
  const lat = Number(exif?.GPSLatitude);
  const lon = Number(exif?.GPSLongitude);
  if (!exif || !Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return '';
  const signedLat = exif.GPSLatitudeRef === 'S' ? -Math.abs(lat) : lat;
  const signedLon = exif.GPSLongitudeRef === 'W' ? -Math.abs(lon) : lon;
  return `${signedLat.toFixed(6)}, ${signedLon.toFixed(6)}`;
};

export const uploadFile = async (
  file: ImagePicker.ImagePickerAsset,
  API_BASE_URL: string,
  REPORT_FILES_FOLDER_ID: string
): Promise<string> => {
  const fileName = file.fileName || `upload_${Date.now()}.${file.mimeType?.split('/')[1] || 'jpg'}`;
  const mimeType = file.mimeType || 'application/octet-stream';

  // Expo's fetch can't send React Native's { uri, name, type } FormData parts,
  // so upload natively. This streams from disk, which keeps large videos out of JS memory.
  const response = await new File(file.uri).upload(`${API_BASE_URL}/collections/directus_files/records`, {
    uploadType: UploadType.MULTIPART,
    fieldName: 'file',
    mimeType,
    parameters: {
      folder: REPORT_FILES_FOLDER_ID,
      filename_download: fileName,
      type: mimeType,
      location: getPhotoLocation(file.exif),
    },
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`File upload failed: ${response.status} - ${response.body}`);
  }

  const json = JSON.parse(response.body);
  return json.id;
};

export const createReport = async (
  reportData: {
    description: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  },
  API_BASE_URL: string
): Promise<string> => {
  const payload: ReportData = {
    description: reportData.description,
    first_name: reportData.firstName,
    last_name: reportData.lastName,
    email: reportData.email,
    phone_number: reportData.phone,
  };

  const response = await fetch(`${API_BASE_URL}/collections/report/records`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Report creation failed: ${response.status} - ${errorText}`);
  }

  const json = await response.json();
  return json.id;
};

export const linkFileToReport = async (
  reportId: string,
  fileId: string,
  API_BASE_URL: string
): Promise<void> => {
  const linkData = {
    report_id: reportId,
    directus_files_id: fileId,
  };

  const response = await fetch(`${API_BASE_URL}/collections/report_files/records`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(linkData),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`File linking failed: ${response.status} - ${errorText}`);
  }
};

export const submitCompleteReport = async (
  files: ImagePicker.ImagePickerAsset[],
  reportData: {
    description: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  },
  API_BASE_URL: string,
  REPORT_FILES_FOLDER_ID: string,
  onProgress?: (message: string) => void
): Promise<{ reportId: string; fileCount: number }> => {
  onProgress?.(`Starting submission with ${files.length} files...`);
  
  // Step 1: Upload all files and get their IDs
  const fileIds: string[] = [];
  if (files.length > 0) {
    onProgress?.('Uploading files...');
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      onProgress?.(`Uploading file ${i + 1}/${files.length}: ${file.fileName}`);
      const fileId = await uploadFile(file, API_BASE_URL, REPORT_FILES_FOLDER_ID);
      fileIds.push(fileId);
    }
    onProgress?.('All files uploaded successfully');
  }

  // Step 2: Create the report
  onProgress?.('Creating report...');
  const reportId = await createReport(reportData, API_BASE_URL);

  // Step 3: Link files to report
  if (fileIds.length > 0) {
    onProgress?.('Linking files to report...');
    for (const fileId of fileIds) {
      await linkFileToReport(reportId, fileId, API_BASE_URL);
    }
    onProgress?.('All files linked successfully');
  }

  return { reportId, fileCount: fileIds.length };
};